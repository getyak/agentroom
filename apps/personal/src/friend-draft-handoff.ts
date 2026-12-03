import type { FriendsState } from "./Friends";
import type { Person } from "./SocialProfile";
import type { Message, Run, Thread } from "./types";

export function friendDraftScope(state: FriendsState | null | undefined) {
  if (!state?.enabled || !state.auth?.signedIn || !state.profile || !state.origin || state.sessionExpired) return undefined;
  return JSON.stringify([state.origin, state.profile.code]);
}

const nameKey = (name: string) => name.normalize("NFKC").trim().toLowerCase();
const friendCode = /^AR-(?:[0-9A-F]{4}-){2}[0-9A-F]{4}$/;

export function friendDraftTargetKey(scope: string, threadId: string, clientId: string) {
  return `agentstudio.messenger.friend-draft-target.${JSON.stringify([scope, threadId, clientId])}`;
}

export function readFriendDraftTarget(storage: Pick<Storage, "getItem">, key: string) {
  const code = storage.getItem(key);
  if (code === null) return undefined;
  if (!friendCode.test(code)) throw new Error("无法核查原收件人。");
  return code;
}

// The scope key contains the immutable source reply. Store only its approved recipient.
export function confirmFriendDraftTarget(storage: Pick<Storage, "getItem" | "setItem">, key: string, code: string) {
  const original = readFriendDraftTarget(storage, key);
  if (original) return original;
  if (!friendCode.test(code)) throw new Error("好友码无效。");
  storage.setItem(key, code);
  return code;
}

export function friendDraftRecipients(state: FriendsState | null | undefined, recipientName?: string) {
  if (!state || !friendDraftScope(state)) return [];
  const recipients = new Map<string, Person>();
  const include = ({ code, name }: Person) => {
    if (code !== state.profile?.code) recipients.set(code, { code, name });
  };
  for (const item of state.relationships) {
    if (item.state === "accepted") include(item.person);
  }
  for (const contact of state.socialContacts || []) {
    if (contact.canMessage) include(contact.person);
  }
  return [...recipients.values()].filter(person => !recipientName || nameKey(person.name) === nameKey(recipientName))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.code.localeCompare(b.code));
}

export function friendDraftSendIntent(thread: Thread, input: string, replyTo?: string | null) {
  const command = input.normalize("NFKC").trim().replace(/[。.!！]+$/u, "");
  const chinese = /^(?:请|麻烦)?(?:帮我|替我)?(?:现在|直接|就)?(?:发送(?:给\s*([^吧？?。，,！!\n]{1,32}))?|发给\s*([^吧？?。，,！!\n]{1,32})|发出去|发)吧?$/u.exec(command);
  const english = /^(?:please\s+)?send (?:it|this|the draft)(?: to ([\p{L}\p{N}][\p{L}\p{N} .'-]{0,31}))?$/iu.exec(command);
  if (!chinese && !english) return undefined;

  const reply = thread.messages.at(-1);
  const request = thread.messages.at(-2);
  if (!reply || !request || request.role !== "user" || (replyTo && replyTo !== reply.id)) return undefined;
  if (!/^[A-Za-z0-9_-]{10,68}$/.test(reply.id)) return undefined;
  const run = thread.runs.find(item => item.id === reply.runId);
  if (run?.messageId !== request.id || !canDraftToFriend(thread, reply, run)) return undefined;

  const draft = request.text.normalize("NFKC").trim();
  const originalRecipient = /^(?:请|麻烦)?(?:帮我|替我)?(?:写|起草|拟)[^？?。!！\n]{0,64}?(?:发给|给)\s*([^的？?。，,！!\n]{1,32})的[^？?\n]{1,64}$/u.exec(draft)?.[1] ??
    /^(?:please\s+)?(?:write|draft) [^?!\n]{1,80}?(?: to send to| for) ([\p{L}\p{N}][\p{L}\p{N} .'-]{0,31})$/iu.exec(draft.replace(/[.!]+$/u, ""))?.[1];
  if (!originalRecipient) return undefined;
  const recipientName = (chinese?.[1] ?? chinese?.[2] ?? english?.[1] ?? originalRecipient).trim();
  return recipientName ? { recipientName, text: reply.text, clientId: `agent-draft-${reply.id}` } : undefined;
}

export function canDraftToFriend(thread: Thread, message: Message, run: Run | undefined) {
  return thread.kind === "direct" && !thread.purpose && !thread.sharedAgent &&
    thread.memberIds?.length === 2 && thread.memberIds.includes("self") &&
    run?.status === "completed" && run.contactSnapshot?.kind === "agent" &&
    Boolean(run.contactId && run.contactId !== "self" && thread.memberIds.includes(run.contactId)) &&
    message.role === "assistant" && message.runId === run.id && message.contactId === run.contactId &&
    !message.noteStatistics && Boolean(message.text.trim());
}
