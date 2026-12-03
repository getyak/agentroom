type Scope = { actorCode: string; sourceId: string; agentId: string; threadId?: string };
type StoredReceipt = { threadId: string; conversationId: string; clientId: string };
export type OwnedExcerptReceipt = Scope & StoredReceipt;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const maximumPending = 16;

function storageKey({ actorCode, sourceId, agentId }: Scope) {
  return `agentroom.ownedExcerptReceipts.${JSON.stringify([actorCode, sourceId, agentId])}`;
}

function readReceipts(key: string): StoredReceipt[] {
  const saved: unknown = JSON.parse(sessionStorage.getItem(key) ?? "[]");
  if (!Array.isArray(saved) || saved.length > maximumPending) return [];
  return saved.flatMap(item => {
    if (!item || typeof item !== "object" || typeof item.threadId !== "string" || !identifier.test(item.threadId) ||
        typeof item.conversationId !== "string" || !uuid.test(item.conversationId) ||
        typeof item.clientId !== "string" || !uuid.test(item.clientId)) return [];
    return [{ threadId: item.threadId, conversationId: item.conversationId, clientId: item.clientId }];
  });
}

export function readOwnedExcerptReceipt(scope: Scope): OwnedExcerptReceipt | undefined {
  try {
    const saved = readReceipts(storageKey(scope)).find(item => scope.threadId === undefined || item.threadId === scope.threadId);
    if (saved) return { ...scope, ...saved };
  } catch { /* An inaccessible tab store cannot recover a receipt. */ }
}

export function writeOwnedExcerptReceipt(receipt: OwnedExcerptReceipt) {
  const key = storageKey(receipt);
  const { threadId, conversationId, clientId } = receipt;
  try {
    const saved = readReceipts(key);
    if (saved.length >= maximumPending || saved.some(item => item.threadId === threadId)) return false;
    sessionStorage.setItem(key, JSON.stringify([...saved, { threadId, conversationId, clientId }]));
    return true;
  } catch { return false; }
}

export function clearOwnedExcerptReceipt(receipt: OwnedExcerptReceipt) {
  const key = storageKey(receipt);
  try {
    const remaining = readReceipts(key).filter(item => item.threadId !== receipt.threadId || item.clientId !== receipt.clientId);
    if (remaining.length) sessionStorage.setItem(key, JSON.stringify(remaining));
    else sessionStorage.removeItem(key);
  } catch { /* A stale receipt can only perform another read. */ }
}
