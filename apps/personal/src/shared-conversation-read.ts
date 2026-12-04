const storageKey = "agentroom.shared-conversation-open";

export function rememberSharedConversationOpen(conversationId: string, version: number) {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({ conversationId, version, expiresAt: Date.now() + 120_000 }));
  } catch { /* A later deliberate visit can retry the mark. */ }
}

export function takeSharedConversationOpen(conversationId: string): number | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
    if (saved?.conversationId !== conversationId) return;
    sessionStorage.removeItem(storageKey);
    if (Number.isSafeInteger(saved.version) && saved.version > 0 && saved.expiresAt > Date.now()) return saved.version;
  } catch { /* Storage may be unavailable in an isolated card window. */ }
}
