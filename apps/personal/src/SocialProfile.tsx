import { contactPresenceBadge } from "./contact-presence";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ArrowUpRight, Bot, MessageCircle, UserPlus } from "lucide-react";
import { Avatar, friendPersonPortrait } from "./ContactAvatar";
import { friendShareUrl, readFriendShareUrl } from "./friend-share-links";
import { sharedAgentPortrait, type SharedAgentCard } from "./SharedAgentProfile";
import "./social-profile.css";
import "./profile-cards.css";

export type Person = { code: string; name: string };
type Presence = "hidden" | "online" | "busy";
type ShowcaseAgent = {
  id?: string;
  name: string;
  description: string;
  sample: string;
  cardToken?: string;
  portrait?: SharedAgentCard["profile"];
};
export type SocialContact = { person: Person; following: boolean; followsYou: boolean; canMessage: boolean; lastMessageAt?: number };
export type SocialProfile = SocialContact & {
  bio: string;
  counts: { following: number; followers: number };
  agents: ShowcaseAgent[];
  presence?: Exclude<Presence, "hidden">;
  presenceExpiresInMs?: number;
  presencePreference?: Presence;
  friendAgents?: string[];
  options?: { id: string; name: string }[];
};
export type SocialProfileInput = {
  name?: string;
  bio: string;
  presence: Presence;
  agents: { id: string; description: string; sample: string; cardToken?: string }[];
};

export function ProfileStats({ counts }: { counts: SocialProfile["counts"] }) {
  return <dl className="social-stats" data-testid="friends-profile-stats">
    <div><dt>关注</dt><dd data-testid="friends-following-count">{counts.following}</dd></div>
    <div><dt>关注者</dt><dd data-testid="friends-follower-count">{counts.followers}</dd></div>
  </dl>;
}

export function ProfileActions({ profile, busy, showFollow = true, onFollow, onMessage }: {
  profile: Pick<SocialContact, "canMessage" | "following" | "followsYou">; busy?: boolean; showFollow?: boolean;
  onFollow: (following: boolean) => void; onMessage: () => void;
}) {
  if (!showFollow && !profile.canMessage) return null;
  return <div className="friends-actions">
    {profile.canMessage && <button type="button" className="friends-button primary" data-testid="friends-social-message" onClick={onMessage}>
      <MessageCircle size={15} aria-hidden="true" />发消息
    </button>}
    {showFollow && <button type="button" className={`friends-button social-follow${profile.following || profile.canMessage ? "" : " primary"}`}
      data-testid="friends-follow" disabled={busy} onClick={() => onFollow(!profile.following)}>
      {!profile.following && <UserPlus size={15} aria-hidden="true" />}
      {profile.following ? "取消关注" : profile.followsYou ? "回关" : "关注"}
    </button>}
  </div>;
}

type SocialProfileCardSource = { profile: SocialProfile; peer?: never } | {
  profile?: SocialProfile;
  peer: { person: Person; agentNames?: string[] };
};

export function SocialProfileCard({ profile, origin, actions, labels, peer, preview = false }: SocialProfileCardSource & {
  origin: string; actions?: ReactNode; labels?: ReactNode; preview?: boolean;
}) {
  const person = peer ? profile?.person ?? peer.person : profile.person;
  const { bio, presence, agents } = profile ?? {};
  const badge = contactPresenceBadge(presence === "busy" ? "online" : presence);
  const [expiredProfile, setExpiredProfile] = useState<SocialProfile>();
  useEffect(() => {
    if (!profile?.presence) return;
    const remaining = Math.min(45_000, profile.presenceExpiresInMs ?? 45_000);
    const expiresAt = performance.now() + remaining;
    const expire = () => setExpiredProfile(profile);
    const recheck = () => { if (performance.now() >= expiresAt) expire(); };
    const timer = window.setTimeout(expire, remaining);
    document.addEventListener("visibilitychange", recheck);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", recheck); };
  }, [profile]);
  const presenceIndicator = badge && profile !== expiredProfile &&
    <small className="social-presence" data-presence={badge.state} data-testid="friends-profile-presence">{badge.label}</small>;
  const actionGroup = actions && <div className="social-profile-actions">{actions}</div>;
  const AgentTitle = peer ? "h3" : "h4";
  return <article className={`social-profile profile-card-surface${peer ? " social-profile-peer" : ""}`} data-testid="friends-social-profile">
    <header className={`social-profile-header${peer ? "" : " profile-card-header"}`}>
      <span className="social-person-avatar" aria-hidden="true"><Avatar contact={friendPersonPortrait(person.code, person.name)} size="large" /></span>
      <div className="social-person-copy">
        <h2>{person.name}</h2>
        {bio && <p>{bio}</p>}
        {presenceIndicator}
        {!peer && profile && <ProfileStats counts={profile.counts} />}
        {labels}
      </div>
      {peer && actionGroup}
    </header>
    {!peer && actionGroup}
    {(!!agents?.length || !!peer?.agentNames?.length) && <section className="social-showcase" aria-label={peer ? "Agent" : "代表 Agent"}>
      {!peer && <h3>代表 Agent</h3>}
      {agents?.map((agent, index) => {
        const url = agent.cardToken && friendShareUrl(origin, { kind: "card", token: agent.cardToken });
        return <article className={`social-agent${!peer && index === 0 ? " social-agent-featured" : ""}`} key={agent.id ?? index} data-testid="friends-profile-featured-agent">
          <div className="social-agent-body">
            {agent.portrait ? <Avatar size={peer ? "small" : "large"} contact={sharedAgentPortrait({
              name: agent.name, profile: agent.portrait,
            })} /> : <span aria-hidden="true" className="social-agent-avatar"><Bot size={peer ? 18 : 24} strokeWidth={1.55} /></span>}
            <div><AgentTitle>{agent.name}</AgentTitle>{agent.description && <p>{agent.description}</p>}</div>
          </div>
          {agent.sample && (peer ? <details className="social-agent-sample-disclosure">
            <summary>作品示例</summary><blockquote>{agent.sample}</blockquote>
          </details> : <figure className="social-agent-sample"><figcaption>作品示例</figcaption><blockquote>{agent.sample}</blockquote></figure>)}
          {url && (preview ? <button type="button" className="friends-button" disabled>申请对话</button> : <a className="friends-button" href={url} target="_blank" rel="noopener noreferrer"
            aria-label={peer ? `申请与 ${agent.name} 对话` : undefined} data-testid="friends-profile-agent-link">
            申请对话<ArrowUpRight size={15} aria-hidden="true" />
          </a>)}
        </article>;
      })}
      {peer?.agentNames?.map((name, index) => <article className="social-agent" key={`${name}-${index}`} data-testid="friends-peer-profile-agent">
        <div className="social-agent-body">
          <span aria-hidden="true" className="social-agent-avatar"><Bot size={18} strokeWidth={1.55} /></span>
          <h3>{name}</h3>
        </div>
      </article>)}
    </section>}
  </article>;
}

export function SocialProfileEditor({ profile, origin, busy, allowNameEdit, onSave, onCancel }: {
  profile: SocialProfile; origin: string; busy: boolean; allowNameEdit?: boolean;
  onSave: (input: SocialProfileInput) => void; onCancel: () => void;
}) {
  const options = profile.options ?? [];
  const [name, setName] = useState<string>();
  const [bio, setBio] = useState(profile.bio);
  const [presence, setPresence] = useState<Presence>(profile.presencePreference ?? "hidden");
  const [featured, setFeatured] = useState(() => profile.agents.flatMap(agent => agent.id ? [{
    id: agent.id, description: agent.description, sample: agent.sample,
    link: agent.cardToken ? friendShareUrl(origin, { kind: "card", token: agent.cardToken }) : "",
  }] : []));
  const [error, setError] = useState("");
  const choices = options.filter(option => !featured.some(agent => agent.id === option.id))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));
  const update = (id: string, change: Partial<{ description: string; sample: string; link: string }>) =>
    setFeatured(current => current.map(agent => agent.id === id ? { ...agent, ...change } : agent));
  const save = (event: FormEvent) => {
    event.preventDefault();
    const displayName = name?.trim();
    if (allowNameEdit && displayName === "") { setError("请输入名片上显示的昵称。"); return; }
    const agents: SocialProfileInput["agents"] = [];
    for (const { link, ...agent } of featured) {
      const target = link.trim() && readFriendShareUrl(link.trim(), origin);
      if (link.trim() && (!target || target.kind !== "card" || target.handoff)) {
        setError("请填入你在同一服务发布的公开 Agent 名片链接。");
        return;
      }
      agents.push({ ...agent, ...(target && target.kind === "card" && { cardToken: target.token }) });
    }
    setError("");
    onSave({ bio, presence, agents, ...(allowNameEdit && displayName && displayName !== profile.person.name && { name: displayName }) });
  };
  return <form className="social-editor" onSubmit={save} data-testid="friends-profile-editor">
    {allowNameEdit && <label className="friends-field">名片昵称<input value={name ?? profile.person.name} maxLength={64} required
      autoComplete="nickname" onChange={event => setName(event.target.value)} data-testid="friends-profile-name" /></label>}
    <label className="friends-field">一句自我介绍<textarea rows={2} maxLength={160} value={bio}
      onChange={event => setBio(event.target.value)} data-testid="friends-profile-bio" /></label>
    <label className="friends-field">在线状态 · 仅好友可见<select value={presence}
      onChange={event => setPresence(event.target.value as Presence)} data-testid="friends-profile-presence-choice">
      <option value="hidden">隐藏</option><option value="online">客户端在线时显示「在线」</option><option value="busy">客户端在线时显示「忙碌」</option>
    </select></label>
    <small>昵称、简介和代表 Agent 可由持邀请链接或好友码的人查看。</small>
    {featured.map((agent, index) => <fieldset key={agent.id} className="social-editor-agent">
      <legend>{options.find(option => option.id === agent.id)?.name}{index === 0 && " · 主打"}</legend>
      <label className="friends-field">能力简介<input maxLength={120} value={agent.description}
        onChange={event => update(agent.id, { description: event.target.value })} data-testid="friends-featured-description" /></label>
      <label className="friends-field">作品示例<textarea rows={3} maxLength={400} value={agent.sample}
        onChange={event => update(agent.id, { sample: event.target.value })} data-testid="friends-featured-sample" /></label>
      <label className="friends-field">公开 Agent 名片链接（可选）<input type="url" value={agent.link}
        onChange={event => update(agent.id, { link: event.target.value })} data-testid="friends-featured-link" /></label>
      <div className="friends-actions">
        {index > 0 && <button type="button" className="friends-text" onClick={() =>
          setFeatured(current => [agent, ...current.filter(item => item.id !== agent.id)])}>设为主打</button>}
        <button type="button" className="friends-text" onClick={() => setFeatured(current => current.filter(item => item.id !== agent.id))}>移除</button>
      </div>
    </fieldset>)}
    {featured.length < 3 && (choices.length ? <label className="friends-field">添加代表 Agent
      <select value="" data-testid="friends-featured-add" onChange={event => {
        if (event.target.value) {
          const id = event.target.value;
          setFeatured(current => [...current, { id, description: "", sample: "", link: "" }]);
        }
      }}><option value="">选择 Agent</option>{choices.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}</select>
    </label> : !featured.length && <small>在「我的 Agent」打开好友可见后，即可选为代表 Agent。</small>)}
    {error && <p role="alert" className="friends-error">{error}</p>}
    <div className="friends-actions">
      <button type="submit" className="friends-button primary" disabled={busy} data-testid="friends-profile-save">保存名片</button>
      <button type="button" className="friends-button" onClick={onCancel} disabled={busy}>取消</button>
    </div>
  </form>;
}
