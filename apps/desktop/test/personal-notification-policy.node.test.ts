import { describe, expect, it } from "vitest";
import { PersonalNotificationPolicy, type NotificationThread } from "../src/main/personal-notification-policy";

const origin = 100_000;
const prefs = { enabled: true, showName: false, modes: {} };
const room: NotificationThread = { id: "thr_test", title: "Private title", group: true, attention: [], results: [] };
const approval = { threadId: room.id, id: "dec_test", kind: "approval" as const };
const result = (id: string) => ({ threadId: room.id, id, kind: "result" as const, at: origin + 1 });

describe("personal macOS notification policy", () => {
  it("seeds silently, counts conversations, and never repeats the same blocking action", () => {
    const policy = new PersonalNotificationPolicy();
    expect(policy.update([{ ...room, attention: [approval] }], prefs, false, origin).notices).toEqual([]);
    const newDecision = { ...approval, id: "dec_new" };
    const current = [{ ...room, attention: [approval, newDecision] }];
    const changed = policy.update(current, prefs, false, origin + 1);
    expect(changed.badge).toBe(1);
    expect(changed.notices.map(n => n.target)).toEqual([newDecision]);
    expect(policy.update([], prefs, false, origin + 2).badge).toBe(0);
    expect(policy.update(current, prefs, false, origin + 3).notices).toEqual([]);
  });

  it("coalesces group results and respects focus, mute and read state before delivery", () => {
    const policy = new PersonalNotificationPolicy();
    policy.update([], prefs, true, origin);
    const first = result("msg_a"), second = result("msg_b");
    expect(policy.update([{ ...room, results: [first] }], prefs, false, origin + 1).notices).toEqual([]);
    expect(policy.update([{ ...room, results: [first, second] }], prefs, false, origin + 2).notices).toEqual([]);
    const delivered = policy.flush(prefs, false, origin + 10_000);
    expect(delivered.map(n => [n.target?.id, n.body])).toEqual([["msg_b", "有 2 个新结果。"]]);
    expect(policy.flush(prefs, false, origin + 20_000)).toEqual([]);
    const next = result("msg_c");
    policy.update([{ ...room, results: [next] }], prefs, false, origin + 20_001);
    expect(policy.flush(prefs, true, origin + 30_000)).toEqual([]);
    const muted = policy.update([{ ...room, attention: [approval] }], { ...prefs, modes: { thr_test: "mute" } }, false, origin + 30_001);
    expect(muted).toEqual({ notices: [], badge: 1 });
  });
  it("delivers an approval born after launch even if it reaches the first snapshot", () => {
    const policy = new PersonalNotificationPolicy(origin);
    const old = { ...approval, at: origin - 1 };
    const fresh = { ...approval, id: "dec_fresh", at: origin + 1 };
    const change = policy.update([{ ...room, attention: [old, fresh] }], prefs, false, origin + 5);
    expect(change.notices.map(item => item.target?.id)).toEqual(["dec_fresh"]);
    expect(change.badge).toBe(1);
  });

  it("drops read and stale results and honors attention-only mode", () => {
    const policy = new PersonalNotificationPolicy();
    const onlyAttention = { ...prefs, modes: { thr_test: "attention" as const } };
    policy.update([], prefs, false, origin);
    const next = result("msg_read_before_batch");
    policy.update([{ ...room, results: [next] }], prefs, false, origin + 2);
    policy.update([], prefs, false, origin + 3);
    expect(policy.flush(prefs, false, origin + 10_000)).toEqual([]);

    const stale = { ...result("msg_stale"), at: origin - 900_000 };
    expect(policy.update([{ ...room, group: false, results: [stale] }], prefs, false, origin + 11_000).notices).toEqual([]);
    const pending = policy.update([{ ...room, attention: [approval], results: [result("msg_suppressed")] }], onlyAttention, false, origin + 11_001);
    expect(pending.notices.map(notice => notice.target!.kind)).toEqual(["approval"]);
    expect(pending.badge).toBe(1);
  });
});
