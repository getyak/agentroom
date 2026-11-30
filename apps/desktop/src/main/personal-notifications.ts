import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { app, BrowserWindow, Notification, shell } from "electron";
import type { ConversationNotificationMode, PersonalNotificationPreferences, PersonalNotificationTarget } from "@agentstudio/personal/desktop-contract";
import type { PersonalResponse } from "../shared/personal-api";
import { PersonalNotificationPolicy, type NotificationThread, type PersonalNotice } from "./personal-notification-policy";

const modeValues = new Set<string>(["default", "attention", "mute"]);
const isMode = (value: unknown): value is ConversationNotificationMode => typeof value === "string" && modeValues.has(value);
const threadIdPattern = /^thr_[A-Za-z0-9_-]{1,155}$/;
const enabledByPlatform = () => process.platform === "darwin" && Notification.isSupported();
const focused = () => Boolean(BrowserWindow.getFocusedWindow());

type NotificationLog = { shown: PersonalNotice[]; badge: number; click(index: number): void };
declare global {
  var __agentRoomPersonalNotifications: NotificationLog | undefined;
}

function readPreferences(path: string): PersonalNotificationPreferences {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    const entries = Object.entries(parsed?.modes ?? {}).filter((entry): entry is [string, ConversationNotificationMode] =>
      threadIdPattern.test(entry[0]) && isMode(entry[1]));
    return { enabled: parsed.enabled === true, showName: parsed.showName === true, modes: Object.fromEntries(entries) };
  } catch {
    return { enabled: false, showName: false, modes: {} };
  }
}

export class PersonalNotifications {
  private readonly policy = new PersonalNotificationPolicy();
  private readonly log: NotificationLog | undefined;
  private readonly live = new Set<Notification>();
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private batchTimer?: ReturnType<typeof setTimeout>;
  private refreshing = false;
  private dirty = false;
  private failures = 0;
  private stopped = false;
  private badge = -1;
  private prefs: PersonalNotificationPreferences;
  private pendingClick: { token: string; target: PersonalNotificationTarget } | null = null;

  constructor(
    private readonly path: string,
    private readonly snapshot: () => Promise<PersonalResponse>,
    private readonly onOpen: () => void,
  ) {
    this.prefs = readPreferences(path);
    if (process.env.AGENTSTUDIO_TEST_NOTIFICATIONS === "1") {
      this.log = {
        shown: [], badge: 0,
        click: index => {
          const target = this.log?.shown[index]?.target;
          if (target) this.open(target);
        },
      };
      globalThis.__agentRoomPersonalNotifications = this.log;
    }
  }

  get enabled() { return this.prefs.enabled; }

  async command(input: unknown) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("无效的通知设置");
    const { kind, value, threadId } = input as Record<string, unknown>;
    const keys = Object.keys(input);
    if (kind === "state" && keys.length === 1) return this.prefs;
    if (kind === "test" && keys.length === 1 && this.enabled) {
      this.present({ title: "AgentRoom", body: "这是一条测试通知。", silent: true });
      return this.prefs;
    }
    if (kind === "system-settings" && keys.length === 1 && process.platform === "darwin") {
      await shell.openExternal("x-apple.systempreferences:com.apple.Notifications-Settings.extension");
      return this.prefs;
    }
    const old = this.prefs;
    let next: PersonalNotificationPreferences;
    if ((kind === "enabled" || kind === "show-name") && keys.length === 2 && typeof value === "boolean") {
      next = { ...old, ...(kind === "enabled" ? { enabled: value } : { showName: value }) };
    } else if (kind === "mode" && keys.length === 3 && typeof threadId === "string" && threadIdPattern.test(threadId) &&
        isMode(value)) {
      const nextModes = { ...old.modes };
      if (value === "default") delete nextModes[threadId];
      else nextModes[threadId] = value;
      next = { ...old, modes: nextModes };
    } else throw new Error("无效的通知设置");
    const tmp = `${this.path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      renameSync(tmp, this.path);
    } finally {
      rmSync(tmp, { force: true });
    }
    this.prefs = next;
    if (old.enabled && !next.enabled) this.clearLive();
    if (next.enabled && !old.enabled) this.present({ title: "AgentRoom", body: "桌面通知已开启。", silent: true });
    return next;
  }

  invalidate() {
    if (this.stopped) return;
    this.dirty = true;
    if (this.refreshing || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      void this.refresh();
    }, 350);
    this.refreshTimer.unref();
  }

  private async refresh() {
    if (this.stopped) return;
    this.refreshing = true;
    this.dirty = false;
    let loaded = false;
    try {
      const response = await this.snapshot();
      if (this.stopped || response.status !== 200) return;
      const { threads } = response.body as { threads: NotificationThread[] };
      const result = this.policy.update(threads, this.prefs, focused(), Date.now());
      loaded = true;
      if (result.badge !== this.badge) {
        this.badge = result.badge;
        if (this.log) this.log.badge = this.badge;
        else if (process.platform === "darwin") app.dock?.setBadge(this.badge ? String(this.badge) : "");
      }
      for (const notice of result.notices) this.present(notice);
    } catch {
      // A restarting runtime must not turn the last known tasks into a fresh set.
    } finally {
      this.refreshing = false;
      if (loaded) {
        this.failures = 0;
        if (this.dirty) this.invalidate();
        this.scheduleBatch();
      } else if (!this.stopped && this.failures < 4) {
        const delay = 1_000 * 2 ** this.failures++;
        this.refreshTimer = setTimeout(() => {
          this.refreshTimer = undefined;
          this.invalidate();
        }, delay);
        this.refreshTimer.unref();
      } else if (this.dirty) this.invalidate();
    }
  }

  private scheduleBatch() {
    clearTimeout(this.batchTimer);
    const due = this.policy.nextBatchAt;
    if (this.stopped || !Number.isFinite(due)) return;
    this.batchTimer = setTimeout(() => {
      // Read the current queue and cursors before delivery instead of using the previous snapshot.
      this.invalidate();
    }, Math.max(0, due - Date.now()));
    this.batchTimer.unref();
  }

  private present(notice: PersonalNotice) {
    if (this.stopped) return;
    if (this.log) {
      this.log.shown.push(notice);
      return;
    }
    if (!enabledByPlatform()) return;
    const { title, body, silent, target } = notice;
    const notification = new Notification({ title, body, silent, ...(target ? { groupId: target.threadId } : {}) });
    const release = () => this.live.delete(notification);
    notification.on("click", () => { if (target) this.open(target); release(); });
    notification.on("close", release);
    notification.on("failed", release);
    this.live.add(notification);
    if (this.live.size > 50) {
      const oldest = this.live.values().next().value;
      if (oldest) { this.live.delete(oldest); oldest.close(); }
    }
    notification.show();
  }

  private open(target: PersonalNotificationTarget) {
    if (this.stopped) return;
    this.pendingClick = { token: randomUUID(), target };
    this.onOpen();
  }

  peekClick() { return this.pendingClick; }

  ackClick(token: unknown) {
    if (this.pendingClick?.token === token) this.pendingClick = null;
  }

  private clearLive() {
    for (const notification of this.live) notification.close();
    this.live.clear();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.refreshTimer);
    clearTimeout(this.batchTimer);
    this.clearLive();
  }
}
