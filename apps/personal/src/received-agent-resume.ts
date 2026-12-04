import { RequestError } from "./api";
import type { SharedAgentCard } from "./SharedAgentProfile";

const conversationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sessionBindingPattern = /^[a-f0-9]{64}$/;

export type AgentCardConversation = {
  conversation: { id: string; nickname: string };
  readSequence?: number;
  readBaseline?: number;
  messages: {
    id: string;
    role: "visitor" | "agent";
    text: string;
    createdAt?: number;
    readSequence?: number;
    status?: "pending" | "queued" | "running" | "sent" | "failed" | "denied" | "withdrawn";
  }[];
  access: "unrequested" | "pending" | "allowed" | "denied";
  expiresAt: number | null;
  shareExpired?: boolean;
  pendingRequestId?: string;
  busy: boolean;
};

export type ReceivedAgentResume = {
  cardId: string;
  ownerCode: string;
  card: SharedAgentCard;
  view: AgentCardConversation;
  sessionBinding: string;
  pendingManageUrl?: string;
};

export function readReceivedAgentResumeHash(hash: string) {
  const [field, id] = hash.slice(1).split("=");
  return field === "received" && id && conversationIdPattern.test(id) && hash === `#received=${id}` ? id : undefined;
}

export function receivedAgentResumeHref(conversationId: string | undefined, action: "chat" | "access" | undefined,
  legacy: string, supported: boolean | undefined) {
  if (!action) return undefined;
  if (action === "chat" || supported === undefined) return legacy;
  return supported === true && conversationId && conversationIdPattern.test(conversationId)
    ? `/friends#received=${conversationId}` : undefined;
}

export async function readReceivedAgentConversation(actorCode: string, conversationId: string, signal: AbortSignal,
  currentBinding?: string): Promise<ReceivedAgentResume> {
  async function request<T>(sessionBinding?: string) {
    const response = await fetch("/api/friends", {
      method: "POST", credentials: "same-origin", redirect: "error", cache: "no-store",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8_000)]),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "card-received-resume", actorCode, conversationId, ...(sessionBinding && { sessionBinding }) }),
    });
    const result = await response.json();
    if (!response.ok) throw new RequestError(result?.error?.message, result?.error?.code, response.status);
    signal.throwIfAborted();
    return result as T;
  }
  const changed = () => new RequestError("登录状态或原对话已改变。", "friend_login_changed", 409);
  const snapshot = await request<ReceivedAgentResume>();
  if (snapshot?.view?.conversation?.id !== conversationId || !conversationIdPattern.test(snapshot.cardId) ||
      !sessionBindingPattern.test(snapshot.sessionBinding) || currentBinding && currentBinding !== snapshot.sessionBinding ||
      !snapshot.card || !["email", "friend"].includes(snapshot.card.audience) || !Array.isArray(snapshot.view.messages)) {
    throw changed();
  }
  const proof = await request<{ confirmed?: true }>(snapshot.sessionBinding);
  if (proof?.confirmed !== true) throw changed();
  return snapshot;
}
