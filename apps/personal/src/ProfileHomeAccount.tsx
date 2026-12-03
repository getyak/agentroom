import { useState, type ReactNode } from "react";
import { ArrowLeft, Eye, Link2, Pencil, Settings2, UserPlus } from "lucide-react";
import { Avatar, friendPersonPortrait } from "./ContactAvatar";
import type { FriendsState } from "./Friends";
import { ShareField } from "./FriendShare";
import { getProfileAccountStatus, previewSocialProfile } from "./profile-home";
import { SocialProfileCard, SocialProfileEditor, type SocialProfileInput } from "./SocialProfile";
import type { Contact } from "./types";

type Section = "home" | "login" | "share" | "preview" | "edit" | "account";
type Props = {
  owner: Contact;
  state: FriendsState | null;
  offline: boolean;
  startSignIn?: boolean;
  hasMatrix?: boolean;
  origin: string;
  busy: boolean;
  signIn: ReactNode;
  inviteControls: ReactNode;
  accountPrivacy?: ReactNode;
  onRetry: () => void;
  onAddFriend: () => void;
  onSave: (input: SocialProfileInput) => Promise<boolean>;
  onSignOut: () => Promise<boolean>;
  onNotice: (message: string) => void;
};

const accountCopy = {
  loading: ["正在检查登录状态", "本机资料可以继续使用。"],
  offline: ["好友服务暂不可用", "本机资料和 Agent 仍可使用。"],
  unconfigured: ["仅在本机使用", "此工作区尚未连接好友服务。"],
  "signed-in": ["已登录", ""],
  "signed-out": ["未登录", "登录后可分享个人名片和添加好友。"],
  expired: ["登录已过期", "重新登录后可继续分享名片和添加好友。"],
  "login-unavailable": ["登录暂不可用", "账号登录暂不可用。本机资料和 Agent 仍可使用。"],
  legacy: ["本机好友名片", "此好友服务尚未开通账号登录。"],
} as const;

export function ProfileHomeAccount({ owner, state, offline, startSignIn, hasMatrix, origin, busy, signIn, inviteControls, accountPrivacy, onRetry, onAddFriend, onSave, onSignOut, onNotice }: Props) {
  const [selection, setSelection] = useState<{ section: Section; profileCode?: string }>({ section: startSignIn ? "login" : "home" });
  const [audience, setAudience] = useState<"visitor" | "friend">("visitor");
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const status = getProfileAccountStatus(state, offline);
  const [label, description] = accountCopy[status];
  const person = state?.profile;
  const profile = state?.socialProfile;
  const signedIn = status === "signed-in" && !!person;
  const canSignIn = status === "signed-out" || status === "expired";
  const setSection = (section: Section) => {
    setSelection({ section, profileCode: signedIn ? person?.code : undefined });
    setConfirmSignOut(false);
  };
  const goHome = () => setSection("home");
  const section = selection.profileCode && selection.profileCode !== person?.code ? "home" : selection.section;
  const waiting = (section === "login" || section === "share") && canSignIn;
  const current = section === "login" && !waiting ? "home" : section;
  const published = profile?.options ?? state?.profileAgents ?? [...(state?.localProfileAgents || []), ...(state?.otherProfileAgents || [])];
  const preview = current === "preview" && signedIn && profile && previewSocialProfile(profile, published, audience);
  const displayName = signedIn ? person.name : owner.name === "你" ? "我的工作区" : owner.name;

  return <div className="im-my-account" data-testid="im-me-account" data-status={status}>
    {current !== "home" && <button type="button" className="im-text-button" data-testid="im-me-home" onClick={goHome}><ArrowLeft size={16} />返回我的名片</button>}
    {waiting ? signIn : current === "share" && signedIn ? <section className="friends-card">
      <h3>分享我的名片</h3>
      <p className="im-my-description">对方打开邀请后，可以先看名片，再登录发送好友申请。</p>
      <ShareField label="我的好友码" value={person.code} testId="friends-my-code" onCopied={onNotice} copyOnClick />
      {inviteControls}
    </section> : current === "preview" && preview ? <section className="friends-card" data-testid="im-me-preview">
      <div className="friends-actions" aria-label="名片预览视角">
        <button type="button" className="friends-button" aria-pressed={audience === "visitor"} data-testid="im-me-preview-visitor" onClick={() => setAudience("visitor")}>受邀访客</button>
        <button type="button" className="friends-button" aria-pressed={audience === "friend"} data-testid="im-me-preview-friend" onClick={() => setAudience("friend")}>AgentRoom 好友</button>
      </div>
      <SocialProfileCard profile={preview} origin={origin} preview actions={<button type="button" className="friends-button primary" disabled>
        {audience === "visitor" ? "发送好友申请" : "发消息"}</button>} />
      {!!preview.friendAgents?.length && <div><h3>好友可见的 Agent</h3><ul className="friends-profile-agents">
        {preview.friendAgents.map((name, index) => <li key={index}>{name}</li>)}</ul></div>}
    </section> : current === "edit" && signedIn && profile ? <SocialProfileEditor key={person.code} profile={profile} origin={origin} busy={busy} allowNameEdit={state?.profileNameEditing}
      onSave={async input => { if (await onSave(input)) goHome(); }} onCancel={goHome} /> :
    current === "account" && signedIn ? <section className="friends-card">
      <h3>账号管理</h3><p>{person.name}</p>
      <ShareField label="好友码" value={person.code} testId="friends-my-code" onCopied={onNotice} copyOnClick />
      {accountPrivacy}
      {confirmSignOut ? <><p className="im-my-description">退出这台设备后，分享名片和添加好友需要重新登录。本机资料仍可使用。</p>
        <div className="friends-actions">
          <button type="button" className="friends-button primary" disabled={busy} data-testid="im-me-confirm-sign-out" onClick={() => void onSignOut().then(ok => { if (ok) goHome(); })}>确认退出</button>
          <button type="button" className="friends-button" disabled={busy} onClick={() => setConfirmSignOut(false)}>取消</button>
        </div></> : <button type="button" className="friends-button" disabled={busy} data-testid="friends-account-logout" onClick={() => setConfirmSignOut(true)}>退出此设备的登录</button>}
    </section> : <>
      <section className="im-my-owner" aria-label="个人资料" data-testid="im-me-identity">
        <Avatar contact={signedIn ? friendPersonPortrait(person.code, displayName) : { ...owner, name: displayName }} size="large" />
        <div><h3>{displayName}</h3><small>{signedIn ? profile?.bio || "我的个人名片" : "本机工作区"}</small></div>
      </section>
      <section className="friends-card im-my-account-status" data-testid={signedIn ? "friends-account-signed-in" : undefined}>
        <div className="im-my-account-heading">
          <div><h3>AgentRoom 账号</h3><span className="im-my-account-state" role="status">{label}</span></div>
          {signedIn && <button type="button" className="im-text-button" data-testid="im-me-account-settings" onClick={() => setSection("account")}><Settings2 size={15} />管理账号</button>}
          {canSignIn && <button type="button" className="friends-button primary" data-testid="im-me-sign-in" onClick={() => setSection("login")}>{status === "expired" ? "重新登录" : "登录 AgentRoom"}</button>}
          {status === "offline" && <button type="button" className="friends-button" data-testid="im-me-account-retry" onClick={onRetry}>重试</button>}
        </div>
        {description && <p className="im-my-description">{description}</p>}
        {signedIn && <ShareField label="我的好友码" value={person.code} testId="friends-my-code" onCopied={onNotice} copyOnClick />}
      </section>
      {(signedIn || canSignIn || hasMatrix || status === "legacy" && state?.profile) && <div className="friends-actions im-my-account-actions">
        {(signedIn || canSignIn) && <button type="button" className="friends-button primary" data-testid="im-me-share" onClick={() => setSection("share")}><Link2 size={16} />分享我的名片</button>}
        <button type="button" className="friends-button" data-testid="im-me-add-friend" onClick={onAddFriend}><UserPlus size={16} />添加好友</button>
        {signedIn && profile && <>
          <button type="button" className="friends-button" data-testid="im-me-preview-open" onClick={() => { setAudience("visitor"); setSection("preview"); }}><Eye size={16} />预览名片</button>
          <button type="button" className="im-text-button" data-testid="friends-profile-edit" onClick={() => setSection("edit")}><Pencil size={15} />编辑名片</button>
        </>}
      </div>}
    </>}
  </div>;
}
