import { useState } from "react";
import { friendsDiagnostic } from "./friends-diagnostics";

export function FriendsFailure({ message, error, step, origin, retry, retryLabel = "重试", testId = "friends-error" }: {
  message: string; error: unknown; step: string; origin?: string; retry?: () => void; retryLabel?: string; testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState("");
  const copy = async () => {
    const report = friendsDiagnostic(error, step, origin);
    try {
      await navigator.clipboard.writeText(report);
      setManual("");
      setCopied(true);
    } catch {
      setCopied(false);
      setManual(report);
    }
  };
  return <div className="friends-error friends-failure" data-testid={testId}>
    <p role="alert">{message}</p>
    <div className="friends-actions">
      {retry && <button type="button" className="friends-text" data-testid="friends-retry" onClick={retry}>{retryLabel}</button>}
      <button type="button" className="friends-text" data-testid="friends-copy-diagnostic" onClick={() => void copy()}>复制诊断</button>
      {copied && <small role="status">已复制</small>}
    </div>
    {manual && <label className="friends-field">手动复制诊断
      <textarea data-testid="friends-diagnostic-text" readOnly rows={5} value={manual} onFocus={event => event.currentTarget.select()} />
    </label>}
  </div>;
}
