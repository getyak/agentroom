import { useRef, useState } from "react";
import { ArrowUpRight, Copy, Download } from "lucide-react";
import { desktopFriendShareUrl, friendShareUrl, type FriendShareTarget } from "./friend-share-links";

const macReleases = "https://github.com/getyak/agentroom/releases";

export function ShareField({ label, value, testId, onCopied, copyOnClick = false }: {
  label: string; value: string; testId: string; onCopied: (message: string) => void; copyOnClick?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const copy = () => {
    input.current?.focus();
    input.current?.select();
    try {
      if (document.execCommand("copy")) { onCopied("已复制"); return; }
    } catch { /* Some browsers require the Clipboard API. */ }
    if (navigator.clipboard) void navigator.clipboard.writeText(value).then(() => onCopied("已复制"), () => onCopied("已选中文本，可手动复制"));
    else onCopied("已选中文本，可手动复制");
  };
  return <div className="friends-field"><label htmlFor={testId}>{label}</label><div className="friends-row">
    <input ref={input} id={testId} readOnly value={value} data-testid={testId} onFocus={event => event.currentTarget.select()}
      className={copyOnClick ? "friends-copy-value" : undefined} onClick={copyOnClick ? copy : undefined} />
    <button type="button" className="friends-button" onClick={copy} aria-label={`复制${label}`} data-testid={`${testId}-copy`}><Copy size={15} />复制</button>
  </div></div>;
}

export function FriendShareEntry({ target, inviter, macDownloadUrl, onContinue }: {
  target: FriendShareTarget; inviter?: string; macDownloadUrl?: string; onContinue: () => void;
}) {
  const [notice, setNotice] = useState("");
  const mac = /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints < 2;
  const continueWeb = <button type="button" className={`friends-button${mac ? "" : " primary"}`} data-testid="friends-share-continue" onClick={onContinue}>在网页继续</button>;
  return <section className="friends-card friends-share-entry" data-testid="friends-share-entry">
    <h2>{target.kind === "agent" ? "打开共享 Agent" : inviter ? `${inviter} 邀请你加好友` : "打开好友邀请"}</h2>
    {target.kind === "agent" && <p className="friends-muted">请使用获授权的 AgentRoom 账号打开。</p>}
    <div className="friends-actions">
      {mac && <a className="friends-button primary" data-testid="friends-share-desktop" href={desktopFriendShareUrl(location.origin, target)}><ArrowUpRight size={16} />打开 AgentRoom</a>}
      {continueWeb}
      <a className="friends-button" href={macDownloadUrl || macReleases} target="_blank" rel="noopener noreferrer" data-testid="friends-share-download"><Download size={16} />下载 Mac 版</a>
    </div>
    <small>{macDownloadUrl
      ? mac ? "安装后回到此页，点击「打开 AgentRoom」继续。" : "可复制链接，在 Mac 上下载并继续。"
      : "桌面版适用于 Apple 芯片 Mac，需配置此邀请使用的好友服务。也可以直接在网页继续。"}</small>
    <ShareField label="分享链接" value={friendShareUrl(location.origin, target)} testId="friends-share-url" onCopied={setNotice} />
    {notice && <small role="status">{notice}</small>}
  </section>;
}
