import type { PersonalNotificationPreferences, PersonalNotificationTarget } from "@agentstudio/personal/desktop-contract";

type AttentionEvent = PersonalNotificationTarget & { at?: number };
type Result = AttentionEvent & { at: number };
export type NotificationThread = { id: string; title: string; group: boolean; attention: AttentionEvent[]; results: Result[] };
export type PersonalNotice = { title: string; body: string; silent: boolean; target?: PersonalNotificationTarget };

const groupDelayMs = 5_000;
const resultLifetimeMs = 15 * 60_000;
const seenLimit = 5_000;
const inboxCopy = {
  approval: "有一项操作等待审批。",
  decision: "Agent 正在等你确认。",
  "decision-recovery": "有一项操作的结果需要核查。",
  input: "Agent 需要你补充信息。",
  "message-input": "Agent 需要你补充信息。",
  recovery: "有一项任务需要你处理。",
  "work-recovery": "有一件作品需要你处理。",
  result: "有一个新结果可以查看。",
};

const key = (event: PersonalNotificationTarget) => `${event.threadId}:${event.kind}:${event.id}`;
const allowed = (prefs: PersonalNotificationPreferences, target: PersonalNotificationTarget) =>
  prefs.enabled && prefs.modes[target.threadId] !== "mute" &&
  (target.kind !== "result" || prefs.modes[target.threadId] !== "attention");

function notice(thread: NotificationThread, target: PersonalNotificationTarget, prefs: PersonalNotificationPreferences, count = 1): PersonalNotice {
  return {
    title: (prefs.showName && thread.title.replace(/\s+/g, " ").trim().slice(0, 64)) || "AgentRoom",
    body: count > 1 ? `有 ${count} 个新结果。` : inboxCopy[target.kind],
    silent: target.kind === "result",
    target: { kind: target.kind, id: target.id, threadId: target.threadId },
  };
}

export class PersonalNotificationPolicy {
  private seeded = false;
  private seen = new Set<string>();
  private threads = new Map<string, NotificationThread>();
  private batches = new Map<string, { due: number; ids: Set<string> }>();

  constructor(private readonly startupAt = Date.now()) {}

  update(threads: NotificationThread[], prefs: PersonalNotificationPreferences, focused: boolean, now: number) {
    this.threads = new Map(threads.map(thread => [thread.id, thread]));
    const notices: PersonalNotice[] = [];
    for (const thread of threads) {
      for (const event of [...thread.attention, ...thread.results]) {
        const id = key(event);
        if (this.seen.has(id)) continue;
        this.seen.add(id);
        if (focused || !allowed(prefs, event)) continue;
        if (!this.seeded && (event.at === undefined || event.at < this.startupAt)) continue;
        if (event.kind === "result" && (event.at === undefined || event.at < now - resultLifetimeMs)) continue;
        if (thread.group && event.kind === "result") {
          const batch = this.batches.get(thread.id) || { due: now + groupDelayMs, ids: new Set<string>() };
          batch.ids.add(event.id);
          this.batches.set(thread.id, batch);
        } else notices.push(notice(thread, event, prefs));
      }
    }
    this.seeded = true;
    if (this.seen.size > seenLimit) {
      const current = threads.flatMap(thread => [...thread.attention, ...thread.results].map(key));
      this.seen = new Set([...Array.from(this.seen).slice(-seenLimit), ...current]);
    }
    notices.push(...this.flush(prefs, focused, now));
    return { notices, badge: threads.filter(thread => thread.attention.length).length };
  }

  get nextBatchAt() {
    return Math.min(Infinity, ...Array.from(this.batches.values(), batch => batch.due));
  }

  flush(prefs: PersonalNotificationPreferences, focused: boolean, now: number) {
    const notices: PersonalNotice[] = [];
    for (const [threadId, batch] of this.batches) {
      if (!focused && prefs.enabled && prefs.modes[threadId] !== "mute" && prefs.modes[threadId] !== "attention" && batch.due > now) continue;
      this.batches.delete(threadId);
      const thread = this.threads.get(threadId);
      if (!thread || focused) continue;
      const results = thread.results.filter(result => batch.ids.has(result.id) && allowed(prefs, result));
      const target = results.at(-1);
      if (target) notices.push(notice(thread, target, prefs, results.length));
    }
    return notices;
  }
}
