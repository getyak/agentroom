import type { FriendsState } from "./Friends";
import type { Person } from "./SocialProfile";
import type { Message, Run, Thread } from "./types";

export function friendDraftScope(state: FriendsState | null | undefined) {
  if (!state?.enabled || !state.auth?.signedIn || !state.profile || !state.origin || state.sessionExpired) return undefined;
  return JSON.stringify([state.origin, state.profile.code]);
}

export function friendDraftRecipients(state: FriendsState | null | undefined) {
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
  return [...recipients.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.code.localeCompare(b.code));
}

export function canDraftToFriend(thread: Thread, message: Message, run: Run | undefined) {
  return thread.kind === "direct" && !thread.purpose && !thread.sharedAgent &&
    thread.memberIds?.length === 2 && thread.memberIds.includes("self") &&
    run?.status === "completed" && run.contactSnapshot?.kind === "agent" &&
    Boolean(run.contactId && run.contactId !== "self" && thread.memberIds.includes(run.contactId)) &&
    message.role === "assistant" && message.runId === run.id && message.contactId === run.contactId &&
    !message.noteStatistics && Boolean(message.text.trim());
}
