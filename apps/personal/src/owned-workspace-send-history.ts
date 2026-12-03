import type { AccountDraftReceipt } from "./account-draft-state";

type ReceiptScope = { actorCode: string; sourceId: string; agentId: string; threadId?: string };

export type OwnedSendReceipt = ReceiptScope & { threadId: string; clientId: string; recordedAt: number; draft?: AccountDraftReceipt };
type ReceiptHistory = Pick<History, "state" | "replaceState">;
type ReceiptStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const receiptKey = "agentroomOwnedSendReceipt";
const receiptLifetime = 120_000;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;
const clientIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function readAccountDraftReceipt(value: unknown, actorCode: string, key: string): AccountDraftReceipt | undefined {
  const saved = record(value);
  if (!saved || saved.actorCode !== actorCode || saved.key !== key || typeof saved.identity !== "string" ||
      saved.identity.length > 1024) return;
  const { identity, version, editId } = saved;
  if (version !== undefined && (typeof version !== "number" || !Number.isSafeInteger(version) || version < 0)) return;
  if (editId !== undefined && (typeof editId !== "string" || !clientIdPattern.test(editId))) return;
  return { identity, actorCode, key, version, editId };
}

export function matchesOwnedSendScope(receipt: OwnedSendReceipt, scope: ReceiptScope) {
  return receipt.actorCode === scope.actorCode && receipt.sourceId === scope.sourceId && receipt.agentId === scope.agentId &&
    (scope.threadId === undefined || receipt.threadId === scope.threadId);
}

export function readOwnedSendReceipt(state: unknown, scope: ReceiptScope): OwnedSendReceipt | undefined {
  return parseReceipt(record(state)?.[receiptKey], scope);
}

function parseReceipt(value: unknown, scope: ReceiptScope): OwnedSendReceipt | undefined {
  const saved = record(value);
  if (!saved || typeof saved.actorCode !== "string" || typeof saved.sourceId !== "string" ||
      typeof saved.agentId !== "string" || typeof saved.threadId !== "string" || !identifier.test(saved.threadId) ||
      typeof saved.clientId !== "string" || !clientIdPattern.test(saved.clientId) ||
      typeof saved.recordedAt !== "number" || !Number.isSafeInteger(saved.recordedAt)) return;
  const draft = readAccountDraftReceipt(saved.draft, saved.actorCode, `workspace/${saved.sourceId}/${saved.threadId}`);
  const receipt = {
    actorCode: saved.actorCode, sourceId: saved.sourceId, agentId: saved.agentId, threadId: saved.threadId,
    clientId: saved.clientId, recordedAt: saved.recordedAt, ...(draft && { draft }),
  };
  return matchesOwnedSendScope(receipt, scope) ? receipt : undefined;
}

function publicReceipt({ actorCode, sourceId, agentId, threadId, clientId, recordedAt, draft }: OwnedSendReceipt): OwnedSendReceipt {
  return { actorCode, sourceId, agentId, threadId, clientId, recordedAt, ...(draft && { draft }) };
}

export function ownedSendReceiptExpired(receipt: OwnedSendReceipt, now = Date.now()) {
  const age = now - receipt.recordedAt;
  return age < 0 || age >= receiptLifetime;
}

export function storeOwnedSendReceipt(history: ReceiptHistory, receipt: OwnedSendReceipt) {
  const existing = record(history.state);
  if (history.state !== null && !existing) return;
  try {
    history.replaceState({ ...existing, [receiptKey]: publicReceipt(receipt) }, "");
  } catch { /* The active tab can still check its in-memory receipt. */ }
}

function desktopStorageKey({ actorCode, sourceId, agentId }: ReceiptScope) {
  return `agentroom.desktopOwnedSendReceipts.${JSON.stringify([actorCode, sourceId, agentId])}`;
}

function desktopReceipts(storage: ReceiptStorage, scope: ReceiptScope): OwnedSendReceipt[] {
  const saved: unknown = JSON.parse(storage.getItem(desktopStorageKey(scope)) ?? "[]");
  if (!Array.isArray(saved)) return [];
  return saved.flatMap(item => {
    const receipt = parseReceipt(item, { ...scope, threadId: undefined });
    return receipt ? [receipt] : [];
  });
}

export function readDesktopOwnedSendReceipt(scope: ReceiptScope, storage?: ReceiptStorage) {
  try {
    return desktopReceipts(storage ?? sessionStorage, scope).find(receipt => matchesOwnedSendScope(receipt, scope));
  } catch { /* The receipt cannot be recovered when tab storage is unavailable. */ }
}

export function storeDesktopOwnedSendReceipt(receipt: OwnedSendReceipt, storage?: ReceiptStorage) {
  try {
    const tab = storage ?? sessionStorage;
    const remaining = desktopReceipts(tab, receipt).filter(previous => previous.threadId !== receipt.threadId);
    tab.setItem(desktopStorageKey(receipt), JSON.stringify([publicReceipt(receipt), ...remaining]));
  } catch { /* The active chat can still check its in-memory receipt. */ }
}

export function clearDesktopOwnedSendReceipt(receipt: OwnedSendReceipt, storage?: ReceiptStorage) {
  try {
    const tab = storage ?? sessionStorage;
    const key = desktopStorageKey(receipt);
    const remaining = desktopReceipts(tab, receipt).filter(previous => previous.clientId !== receipt.clientId);
    if (remaining.length) tab.setItem(key, JSON.stringify(remaining));
    else tab.removeItem(key);
  } catch { /* A stale receipt can only perform another read. */ }
}

export function clearOwnedSendReceipt(history: ReceiptHistory, clientId: string) {
  const existing = record(history.state);
  if (record(existing?.[receiptKey])?.clientId !== clientId) return;
  const next = { ...existing };
  delete next[receiptKey];
  try { history.replaceState(next, ""); }
  catch { /* A stale history receipt cannot submit a message. */ }
}
