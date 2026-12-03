import { useEffect, useId, useRef, useState } from "react";
import { CircleArrowUp, CircleCheck, Loader2 } from "lucide-react";
import type { DesktopUpdate, PersonalDesktopBridge } from "./desktop-contract";

export function DesktopUpdateControl({ desktop, canApply }: { desktop: PersonalDesktopBridge; canApply: () => boolean }) {
  const [state, setState] = useState<DesktopUpdate>();
  const [dismissed, setDismissed] = useState(false);
  const [checkVisible, setCheckVisible] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const description = useId();

  useEffect(() => {
    let current = true;
    let receivedChange = false;
    const unsubscribe = desktop.onUpdate?.(next => {
      receivedChange = true;
      setState(next);
    });
    void desktop.update?.({ kind: "state" }).then(next => {
      if (current && !receivedChange) setState(next);
    }).catch(() => {});
    return () => { current = false; unsubscribe?.(); };
  }, [desktop]);

  const phase = state?.phase;
  useEffect(() => {
    const visible = phase === "checked" || phase === "checking" || phase === "check-error";
    setCheckVisible(visible);
    if (!visible || phase === "checking") return;
    const delay = setTimeout(() => setCheckVisible(false), 4500);
    return () => clearTimeout(delay);
  }, [phase]);

  if (!state || !desktop.update) return null;
  const version = state.targetVersion;
  if (!version) {
    if (!checkVisible) return null;
    return <div className="im-update-check" data-testid="im-update-status" role="status">
      {phase === "checking" ? "正在检查更新…" : phase === "checked" ? "已是最新版本" : "暂时无法检查更新"}
    </div>;
  }

  const busy = phase === "downloading" || phase === "preparing" || phase === "installing";
  const waiting = phase === "waiting";
  const downloaded = phase === "downloaded";
  const label = phase === "downloading" ? "正在下载更新…" : busy ? "正在准备重启…" : waiting ? "任务结束后自动更新" :
    downloaded ? "下载完成" : phase === "error" ? "更新未完成" : "发现新版本";
  const hint = phase === "downloading" ? "下载期间可以继续使用" : busy ? "即将重新打开 AgentRoom" :
    waiting ? "仍有 Agent 任务或操作待处理" : downloaded ? "已保存到「下载」，解压后安装" :
    state.detail || (state.manual ? "点击直接下载更新" : "点击下载并自动重启");
  const command = (kind: "apply" | "postpone") => {
    if (kind === "apply" && !state.manual && !canApply()) return;
    void desktop.update?.({ kind, version }).catch(() => {});
  };

  return <div className="im-update-control" data-waiting={waiting} data-dismissed={dismissed}
    onMouseEnter={() => setDismissed(false)} onMouseLeave={() => setDismissed(false)}
    onKeyDown={event => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      if (waiting) command("postpone");
      setDismissed(true);
      button.current?.focus();
    }}>
    <button ref={button} type="button" className={`im-icon im-update-button${busy ? " is-busy" : ""}`}
      data-testid="im-update" data-phase={phase} aria-label={`${label} ${version}`} aria-describedby={description}
      aria-disabled={busy || waiting || downloaded} onFocus={() => setDismissed(false)}
      onClick={() => { if (!busy && !waiting && !downloaded) command("apply"); }}>
      {busy ? <Loader2 size={20} aria-hidden="true" className="im-update-spinner" /> :
        downloaded ? <CircleCheck size={20} aria-hidden="true" /> : <CircleArrowUp size={20} aria-hidden="true" />}
      {phase === "available" && <span className="im-update-dot" aria-hidden="true" />}
    </button>
    <div className="im-update-tooltip" id={description} data-testid="im-update-tooltip" role={waiting ? "status" : "tooltip"}>
      <strong>{label}</strong>
      <div className="im-update-versions">
        <span>{state.currentVersion}</span><span aria-hidden="true">→</span><span>{version}</span>
      </div>
      <p>{hint}</p>
      {waiting && <button type="button" data-testid="im-update-postpone" onClick={() => { button.current?.focus(); command("postpone"); setDismissed(true); }}>稍后更新</button>}
    </div>
  </div>;
}
