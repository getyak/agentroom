import { readFriendShareUrl } from "@agentstudio/personal/friend-share-links";

export function readReceivedAgentCard(value: unknown, configuredOrigin: string) {
  const invalid = () => new Error("邀请地址或对话标识无效");
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !["actorCode", "conversationId", "url", "openReadVersion"].includes(key))) throw invalid();
  const { actorCode, conversationId, url, openReadVersion } = input;
  if (typeof actorCode !== "string" || !/^AR-(?:[0-9A-F]{4}-){2}[0-9A-F]{4}$/.test(actorCode) ||
      typeof conversationId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(conversationId) ||
      typeof url !== "string" || url.length > 512 ||
      (openReadVersion !== undefined && (typeof openReadVersion !== "number" || !Number.isSafeInteger(openReadVersion) || openReadVersion < 1))) throw invalid();
  const target = readFriendShareUrl(url, new URL(configuredOrigin).origin);
  if (target?.kind !== "card" || target.handoff) throw invalid();
  return { actorCode, conversationId, token: target.token, ...(openReadVersion !== undefined && { openReadVersion }) };
}
