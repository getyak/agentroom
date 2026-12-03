type ReceiptScope = { actorCode: string; sourceId: string; agentId: string; threadId?: string };

export type OwnedSendReceipt = ReceiptScope & { threadId: string; clientId: string; recordedAt: number };
type ReceiptHistory = Pick<History, "state" | "replaceState">;
const receiptKey = "agentroomOwnedSendReceipt";
const receiptLifetime = 120_000;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const clientIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function matchesOwnedSendScope(receipt: OwnedSendReceipt, scope: ReceiptScope) {
  return receipt.actorCode === scope.actorCode && receipt.sourceId === scope.sourceId && receipt.agentId === scope.agentId &&
    (scope.threadId === undefined || receipt.threadId === scope.threadId);
}

export function readOwnedSendReceipt(state: unknown, scope: ReceiptScope): OwnedSendReceipt | undefined {
  const saved = record(record(state)?.[receiptKey]);
  if (!saved || typeof saved.actorCode !== "string" || typeof saved.sourceId !== "string" ||
      typeof saved.agentId !== "string" || typeof saved.threadId !== "string" || !identifier.test(saved.threadId) ||
      typeof saved.clientId !== "string" || !clientIdPattern.test(saved.clientId) ||
      typeof saved.recordedAt !== "number" || !Number.isSafeInteger(saved.recordedAt)) return;
  const receipt = {
    actorCode: saved.actorCode, sourceId: saved.sourceId, agentId: saved.agentId, threadId: saved.threadId,
    clientId: saved.clientId, recordedAt: saved.recordedAt,
  };
  return matchesOwnedSendScope(receipt, scope) ? receipt : undefined;
}

export function ownedSendReceiptExpired(receipt: OwnedSendReceipt, now = Date.now()) {
  const age = now - receipt.recordedAt;
  return age < 0 || age >= receiptLifetime;
}

export function storeOwnedSendReceipt(history: ReceiptHistory, receipt: OwnedSendReceipt) {
  const existing = record(history.state);
  if (history.state !== null && !existing) return;
  const { actorCode, sourceId, agentId, threadId, clientId, recordedAt } = receipt;
  try {
    history.replaceState({ ...existing, [receiptKey]: { actorCode, sourceId, agentId, threadId, clientId, recordedAt } }, "");
  } catch { /* The active tab can still check its in-memory receipt. */ }
}

export function clearOwnedSendReceipt(history: ReceiptHistory, clientId: string) {
  const existing = record(history.state);
  if (record(existing?.[receiptKey])?.clientId !== clientId) return;
  const next = { ...existing };
  delete next[receiptKey];
  try { history.replaceState(next, ""); }
  catch { /* A stale history receipt cannot submit a message. */ }
}
