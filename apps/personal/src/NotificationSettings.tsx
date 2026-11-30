import { useState } from "react";
import type { PersonalNotificationCommand, PersonalNotificationPreferences } from "./desktop-contract";

export const conversationNotificationModes = [
  ["default", "默认"], ["attention", "仅需要我"], ["mute", "静音"],
] as const;

export function NotificationSettings({ preferences, change }: {
  preferences: PersonalNotificationPreferences;
  change(command: PersonalNotificationCommand): Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const run = async (command: PersonalNotificationCommand) => {
    setBusy(true);
    setNotice("");
    try {
      await change(command);
      if (command.kind === "test") setNotice("已提交测试通知。");
    } catch {
      setNotice("暂时无法更新桌面通知，请重试。");
    } finally {
      setBusy(false);
    }
  };
  return <section className="im-preferences">
    <label className="im-silence-toggle">
      <input type="checkbox" data-testid="personal-notification-enabled" checked={preferences.enabled} disabled={busy}
        onChange={event => void run({ kind: "enabled", value: event.target.checked })} />
      <span>桌面通知</span>
    </label>
    <p className="section-intro">切到其他 App 时，接收需要你处理的事项和已就绪的结果。</p>
    <label className="im-silence-toggle">
      <input type="checkbox" data-testid="personal-notification-show-name" checked={preferences.showName} disabled={!preferences.enabled || busy}
        onChange={event => void run({ kind: "show-name", value: event.target.checked })} />
      <span>在通知中显示会话名</span>
    </label>
    <div className="im-notification-actions">
      <button type="button" className="im-secondary" data-testid="personal-notification-test" disabled={!preferences.enabled || busy}
        onClick={() => void run({ kind: "test" })}>发送测试通知</button>
      <button type="button" className="im-text-button" data-testid="personal-notification-system" disabled={busy}
        onClick={() => void run({ kind: "system-settings" })}>打开 macOS 通知设置</button>
    </div>
    {notice && <p role="status" className="im-field-hint">{notice}</p>}
  </section>;
}
