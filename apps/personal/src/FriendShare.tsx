import { Avatar, syncedAgentPortrait } from "./ContactAvatar";
import { useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ArrowUpRight, Bot, Check, Copy, Download, LockKeyhole, MessageCircle, ShieldCheck, UserPlus } from "lucide-react";
import "./friend-share.css";
import { defaultFriendsOrigin, desktopFriendShareUrl, friendShareUrl, type FriendShareTarget } from "./friend-share-links";

const macReleases = "https://github.com/getyak/agentroom/releases";

export function ShareField({ label, value, testId, onCopied, copyOnClick = false }: {
  label: string; value: string; testId: string; onCopied: (message: string) => void; copyOnClick?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [copiedValue, setCopiedValue] = useState<string>();
  const copied = copiedValue === value;
  const copy = (event: MouseEvent<HTMLButtonElement | HTMLInputElement>) => {
    const button = event.currentTarget;
    const confirm = () => {
      setCopiedValue(value);
      onCopied("已复制");
      if (document.activeElement === input.current) button.focus();
    };
    setCopiedValue(undefined);
    input.current?.focus();
    input.current?.select();
    try {
      if (document.execCommand("copy")) { confirm(); return; }
    } catch { /* Some browsers require the Clipboard API. */ }
    if (navigator.clipboard) void navigator.clipboard.writeText(value).then(confirm, () => onCopied("已选中文本，可手动复制"));
    else onCopied("已选中文本，可手动复制");
  };
  return <div className="friends-field"><label htmlFor={testId}>{label}</label><div className="friends-row">
    <input ref={input} id={testId} readOnly value={value} data-testid={testId} onFocus={event => event.currentTarget.select()}
      className={copyOnClick ? "friends-copy-value" : undefined} onClick={copyOnClick ? copy : undefined} />
    <button type="button" className="friends-button" onClick={copy} aria-label={`复制${label}`} data-testid={`${testId}-copy`}>
      {copied ? <Check size={15} className="friends-copy-check" aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}{copied ? "已复制" : "复制"}
    </button>
  </div></div>;
}

export function SharedAgentIdentity({ name, owner, portrait, children }: { name: string; owner?: string; portrait?: ReactNode; children?: ReactNode }) {
  return <div className="friends-agent-identity" data-testid="friends-agent-identity">
    {portrait ?? <Avatar contact={syncedAgentPortrait(name)} size="large" />}
    <div className="friends-agent-identity-copy">
      <strong>{name}</strong>
      {owner && <small>由 {owner} 分享</small>}
      <div className="friends-share-facts">
        <span><MessageCircle size={13} aria-hidden="true" />文字对话</span>
        <span><LockKeyhole size={13} aria-hidden="true" />仅限获授权的好友</span>
      </div>
      {children}
    </div>
  </div>;
}

export function FriendShareEntry({ target, inviter, macDownloadUrl, onContinue, profile }: {
  target: FriendShareTarget; inviter?: string; macDownloadUrl?: string; onContinue: () => void; profile?: ReactNode;
}) {
  const [notice, setNotice] = useState("");
  const mac = /Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints < 2;
  const agent = target.kind === "agent";
  const continueWeb = <button type="button" className={`friends-button${mac ? "" : " primary"}`} data-testid="friends-share-continue" onClick={onContinue}>在网页继续</button>;
  return <section className={`friends-card friends-share-entry${profile ? " friends-share-profile" : ""}`} data-testid="friends-share-entry">
    {profile ?? <header className="friends-share-hero">
      <span className="friends-share-mark" aria-hidden="true">{agent ? <Bot size={30} strokeWidth={1.6} /> : <UserPlus size={27} strokeWidth={1.6} />}</span>
      <div>
        <h2>{agent ? "打开共享 Agent" : inviter ? `${inviter} 邀请你加好友` : "打开好友邀请"}</h2>
        {agent && <p><ShieldCheck size={15} aria-hidden="true" />请使用获授权的 AgentRoom 账号打开。</p>}
      </div>
    </header>}
    <div className="friends-actions">
      {mac && <a className="friends-button primary" data-testid="friends-share-desktop" href={desktopFriendShareUrl(location.origin, target)}><ArrowUpRight size={16} />打开 AgentRoom</a>}
      {continueWeb}
      <a className="friends-button" href={macDownloadUrl || macReleases} target="_blank" rel="noopener noreferrer" data-testid="friends-share-download"><Download size={16} />下载 Mac 版</a>
    </div>
    <small>{macDownloadUrl
      ? mac ? "安装后回到此页，点击「打开 AgentRoom」继续。" : "可复制链接，在 Mac 上下载并继续。"
      : location.origin === defaultFriendsOrigin
        ? "桌面版适用于 Apple 芯片 Mac。也可以直接在网页继续。"
        : "此邀请使用自建好友服务，可直接在网页继续，也可用连接该服务的桌面版打开。"}</small>
    <ShareField label="分享链接" value={friendShareUrl(location.origin, target)} testId="friends-share-url" onCopied={setNotice} />
    <span className="friends-copy-notice" role="status">{notice}</span>
  </section>;
}
