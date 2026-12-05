import type { FriendMediaRef } from './friend-media';

export type FriendSendReceipt = {
  version: 1;
  state: "committed";
  clientId: string;
  messageId: string;
};

export function matchesFriendReceipt(receipt: FriendSendReceipt | undefined, clientId: string, messageId: string) {
  return receipt?.version === 1 && receipt.state === "committed" &&
    receipt.clientId === clientId && receipt.messageId === messageId;
}

export type ChatSend = {
  clientId: string;
  text: string;
  createdAt: string;
  replyTo?: string;
  image?: string;
  media?: FriendMediaRef[];
  mediaExpired?: true;
  target?: string;
  attempted?: true;
  relationshipVersion?: number;
};

type SendStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const storageKey = (scope: string) => `agentroom.chat-send.${scope}`;

function isChatSend(value: unknown): value is ChatSend {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<ChatSend>;
  return typeof item.clientId === "string" && typeof item.text === "string" &&
    typeof item.createdAt === "string" && Number.isFinite(Date.parse(item.createdAt)) &&
    (item.replyTo === undefined || typeof item.replyTo === "string") &&
    (item.target === undefined || typeof item.target === "string") &&
    (item.image === undefined || typeof item.image === "string") &&
    (item.attempted === undefined || item.attempted === true) &&
    (item.relationshipVersion === undefined || Number.isSafeInteger(item.relationshipVersion)) &&
    (item.mediaExpired === undefined || item.mediaExpired === true) &&
    (item.media === undefined || Array.isArray(item.media) && item.media.length <= 10 &&
      item.media.every(file => file && typeof file.id === "string" && typeof file.name === "string")) &&
    Boolean(item.text.trim() || item.image || item.media?.length);
}

export function readChatQueue(scope: string, storage?: SendStorage): ChatSend[] {
  try {
    const value: unknown = JSON.parse((storage ?? sessionStorage).getItem(storageKey(scope)) ?? "null");
    return (Array.isArray(value) ? value : [value]).filter(isChatSend);
  } catch { return []; }
}

export function readChatSend(scope: string, storage?: SendStorage) {
  return readChatQueue(scope, storage)[0];
}

export function saveChatQueue(scope: string, queue: ChatSend[], storage?: SendStorage): boolean {
  try {
    const tab = storage ?? sessionStorage;
    if (queue.length) tab.setItem(storageKey(scope), JSON.stringify(queue));
    else tab.removeItem(storageKey(scope));
    return true;
  } catch { return false; }
}

export function saveChatSend(scope: string, send: ChatSend | undefined, storage?: SendStorage) {
  return saveChatQueue(scope, send ? [send] : [], storage);
}

export function pendingChatRow(
  rows: readonly { id: string; from?: string; agentId?: string; outgoingClientId?: string; receipt?: FriendSendReceipt }[],
  send: ChatSend | undefined, author?: string, receiptRequired = false,
) {
  return send && !rows.some(row => {
    if (row.agentId || author !== undefined && row.from !== author) return false;
    if (row.receipt !== undefined || receiptRequired) return matchesFriendReceipt(row.receipt, send.clientId, row.id);
    return row.outgoingClientId === send.clientId || row.id === send.clientId;
  }) ? send : undefined;
}
