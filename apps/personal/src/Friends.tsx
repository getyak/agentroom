import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { ArrowLeft, Check, Link2, RefreshCw, Send, UserPlus } from "lucide-react";
import { api, key, RequestError } from "./api";
import { FriendRoom, FriendRooms, friendAction as act, friendError as errorText, type FriendRoomSummary, type SourceAgent } from "./FriendsGroups";
import { GroupInvitationMessage } from "./GroupInvitationMessage";
import { FriendsSignIn } from "./FriendsSignIn";
import { FriendShareEntry, ShareField, SharedAgentIdentity } from "./FriendShare";
import { friendShareUrl, readFriendShareHash, readFriendShareUrl, type FriendShareTarget } from "./friend-share-links";
import { PairedRunnerPanel } from "./PairedRunnerPanel";
import { matrixFriendAddress, matrixFriendLink } from "./matrix-friend-address";
import "./friends.css";

type Person = { code: string; name: string };
type Relationship = {
  person: Person;
  direction: "incoming" | "outgoing";
  state: "pending" | "accepted" | "declined" | "withdrawn" | "removed";
  source: "code" | "invite";
  version: number;
};
type Invitation = { id: string; expiresAt: string; claims: number; revealable?: boolean };
type ProfileAgent = { id: string; name: string };
export type FriendsState = { enabled: boolean; profile: Person | null; relationships: Relationship[]; invitation: Invitation | null; origin?: string; macDownloadUrl?: string; revision?: number; rooms?: FriendRoomSummary[]; auth?: { required: boolean; available: boolean; signedIn: boolean }; profileAgents?: ProfileAgent[]; localProfileAgents?: ProfileAgent[]; otherProfileAgents?: ProfileAgent[]; managedMatrix?: boolean };
type Invite = { id: string; url: string; expiresAt: string };
type FriendMessage = { id: string; from: string; text: string; createdAt: string };
type Candidate = { person: Person; relationship?: Relationship | null; self?: boolean; token?: string; managedMatrixId?: string };
type Decision = "accept" | "decline" | "withdraw" | "remove";

const timestamp = (value: string) => new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });

function FriendProfile({ person, revision, back }: { person: Person; revision?: number; back: () => void }) {
  const [agents, setAgents] = useState<{ name: string }[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let current = true;
    void act<{ agents: { name: string }[] }>("profile-agents", { code: person.code }).then(result => {
      if (current) { setAgents(result.agents); setError(""); }
    }, failure => {
      if (current) { setAgents(null); setError(errorText(failure)); }
    });
    return () => { current = false; };
  }, [person.code, revision]);
  return <section className="friends-card" data-testid="friends-peer-profile">
    <header className="friends-row"><h3>{person.name}</h3><button type="button" className="friends-button"
      data-testid="friends-peer-profile-back" onClick={back}><ArrowLeft size={16} />返回</button></header>
    <small>{person.code}</small>
    <h3>展示的 Agent</h3>
    {error ? <p role="alert" className="friends-error">{error}</p> : agents ? (
      agents.length ? <ul className="friends-profile-agents">{agents.map((agent, index) =>
        <li key={index} data-testid="friends-peer-profile-agent">{agent.name}</li>)}</ul> :
        <p className="friends-muted">这位好友还没有展示 Agent。</p>
    ) : <p className="friends-muted" role="status">正在读取名片…</p>}
  </section>;
}

function registrationKey(browser: boolean) {
  if (browser) {
    try {
      const existing = sessionStorage.getItem("agentroom.friends.registration");
      if (existing) return existing;
      const id = key();
      sessionStorage.setItem("agentroom.friends.registration", id);
      return id;
    } catch { /* The current screen can still create a profile. */ }
  }
  return key();
}

function FriendChat({ profile, friend, revision, refreshCount, onBack }: { profile: Person; friend: Person; revision?: number; refreshCount: number; onBack: () => void }) {
  const [messages, setMessages] = useState<FriendMessage[]>([]);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ clientId: string; text: string } | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    const version = ++generation.current;
    try {
      const result = await act<{ messages: FriendMessage[] }>("messages", { code: friend.code });
      if (version === generation.current) setMessages(result.messages);
    } catch (error) {
      if (version === generation.current) {
        if (error instanceof RequestError && (error.status === 401 || error.status === 403)) setMessages([]);
        setError(errorText(error));
      }
    }
  }, [friend.code]);

  useEffect(() => {
    void refresh();
    const timer = revision === undefined ? window.setInterval(() => void refresh(), 4000) : undefined;
    return () => { window.clearInterval(timer); generation.current++; };
  }, [refresh, revision, refreshCount]);

  useEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [messages.at(-1)?.id]);

  const send = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    if (!pending.current || pending.current.text !== text) pending.current = { text, clientId: key() };
    setBusy(true);
    setError("");
    try {
      const { message } = await act<{ message: FriendMessage }>("send", { code: friend.code, ...pending.current });
      generation.current++;
      setMessages(current => current.some(item => item.id === message.id) ? current : [...current.slice(-99), message]);
      setDraft(current => current.trim() === text ? "" : current);
      pending.current = null;
      void refresh();
    } catch (error) { setError(errorText(error)); }
    finally { setBusy(false); }
  };

  return <section className="friends-chat" data-testid="friends-chat">
    <header className="friends-row"><button type="button" className="friends-button" onClick={onBack} disabled={busy} data-testid="friends-chat-back"><ArrowLeft size={16} />好友</button>
      <div><strong>{friend.name}</strong><small>{friend.code}</small></div></header>
    <div className="friends-messages" role="log" aria-label="好友消息" ref={list}>
      {messages.length ? messages.map(message => <div className={`friends-message ${message.from === profile.code ? "mine" : ""}`} key={message.id} data-testid="friends-message">
        <span><GroupInvitationMessage text={message.text} ownMessage={message.from === profile.code} /></span><time dateTime={message.createdAt}>{timestamp(message.createdAt)}</time>
      </div>) : <p className="friends-muted">还没有消息。</p>}
    </div>
    {error && <p role="alert" className="friends-error">{error}</p>}
    <form className="friends-row" onSubmit={send}>
      <textarea aria-label="给好友的消息" data-testid="friends-message-input" placeholder="输入消息" rows={2} maxLength={4000} value={draft} onChange={event => setDraft(event.target.value)} />
      <button type="submit" className="friends-button primary" disabled={busy || !draft.trim()} data-testid="friends-send"><Send size={16} />发送</button>
    </form>
  </section>;
}

export function Friends({ browser = false, accountOnly = false, shareProfile = false, ownerName = "", sourceAgents = [], shareTarget, shareAgentId, renderAgentList, matrix }: {
  browser?: boolean; accountOnly?: boolean; shareProfile?: boolean; ownerName?: string; sourceAgents?: SourceAgent[];
  shareTarget?: FriendShareTarget; shareAgentId?: string;
  renderAgentList?: (value: { publishedAgents?: ProfileAgent[]; otherAgents?: ProfileAgent[]; busy: boolean;
    onToggle: (contactId: string, visible: boolean) => void; onHide: (agentId: string) => void }) => ReactNode;
  matrix?: { mxid?: string; directory: ReactNode; preferManagedLookup?: boolean; request?: (mxid: string) => Promise<unknown> };
}) {
  const [state, setState] = useState<FriendsState | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);
  const [name, setName] = useState(ownerName);
  const [query, setQuery] = useState("");
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [cardLink, setCardLink] = useState("");
  const [link, setLink] = useState<Invite | null>(null);
  const [selected, setSelected] = useState<Person | null>(null);
  const [viewedProfile, setViewedProfile] = useState<string | null>(null);
  const [openedRoom, setOpenedRoom] = useState<{ groupId: string; agentId?: string } | null>();
  const [continueInBrowser, setContinueInBrowser] = useState(false);
  const room = openedRoom === undefined && shareTarget?.kind === "agent" ? shareTarget : openedRoom;
  const inviteToken = shareTarget?.kind === "friend" ? shareTarget.token : undefined;
  const showShareEntry = browser && Boolean(shareTarget) && !continueInBrowser;
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const registration = useRef<string>(null);
  const inviteKey = useRef<string>(null);
  const generation = useRef(0);
  const currentProfile = useRef<string | undefined>(undefined);
  const latestState = useRef(state);
  latestState.current = state;

  const applyState = useCallback((next: FriendsState) => {
    const code = next.profile?.code;
    if (code !== currentProfile.current) {
      currentProfile.current = code;
      setSelected(null);
      setViewedProfile(null);
      setOpenedRoom(current => current?.agentId ? current : undefined);
      setLink(null);
      setQuery("");
      setConfirmRemove(null);
      inviteKey.current = null;
      setCandidate(current => current?.token ? { person: current.person, token: current.token } : null);
      setCardLink("");
    }
    setState(current => ({ ...next, origin: next.origin || current?.origin }));
  }, []);

  const lockAccount = useCallback(() => {
    const next = latestState.current;
    generation.current++;
    if (next) applyState({
      ...next, profile: null, relationships: [], invitation: null, rooms: [], revision: undefined,
      profileAgents: undefined, localProfileAgents: undefined, otherProfileAgents: undefined,
      auth: { required: true, available: next.auth?.available ?? false, signedIn: false },
    });
  }, [applyState]);

  const refresh = useCallback(async () => {
    const version = ++generation.current;
    try {
      const next = await api<FriendsState>("/friends");
      if (version !== generation.current) return null;
      applyState(next);
      return next;
    } catch (error) {
      if (version === generation.current) setError(errorText(error));
      return null;
    }
  }, [applyState]);

  useEffect(() => { void refresh(); return () => { generation.current++; }; }, [refresh]);
  const observed = useRef<number | undefined>(undefined);
  observed.current = state?.revision;
  const profileCode = state?.profile?.code;
  const supportsWatch = state?.revision !== undefined;
  useEffect(() => {
    if (accountOnly || showShareEntry || !profileCode) return;
    if (!supportsWatch) {
      const timer = window.setInterval(() => void refresh(), 5000);
      return () => window.clearInterval(timer);
    }
    let disposed = false;
    let timer: number | undefined;
    let releaseDelay: (() => void) | undefined;
    let revision = observed.current ?? 0;
    const delay = (ms: number) => new Promise<void>(resolve => {
      releaseDelay = resolve;
      timer = window.setTimeout(resolve, ms);
    });
    const watch = async () => {
      while (!disposed) {
        try {
          const next = browser ? await act<{ revision: number }>("watch", { revision })
            : await api<{ revision: number }>("/friends/watch", { revision });
          if (!disposed) {
            // Re-read on heartbeat as well as on delivery. A transient view or
            // state failure must not permanently consume the notification.
            const current = await refresh();
            if (!disposed && current?.revision !== undefined) {
              revision = current.revision;
              setRefreshCount(count => count + 1);
            } else if (!disposed) {
              await delay(1500);
            }
          }
          if (!Number.isSafeInteger(next.revision)) await delay(1500);
        } catch (error) {
          if (!disposed && error instanceof RequestError && error.code === "friend_login_required") {
            lockAccount();
            await refresh();
            return;
          }
          if (!disposed) await delay(1500);
        }
      }
    };
    void watch();
    return () => { disposed = true; window.clearTimeout(timer); releaseDelay?.(); };
  }, [accountOnly, browser, lockAccount, profileCode, refresh, showShareEntry, supportsWatch]);

  useEffect(() => {
    if (!inviteToken) return;
    let active = true;
    void act<{ person: Person }>("preview", { token: inviteToken }).then(result => {
      if (active) setCandidate({ ...result, token: inviteToken });
    }, error => {
      if (active) setError(errorText(error));
    });
    return () => { active = false; };
  }, [inviteToken]);

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    setNotice("");
    try { await work(); }
    catch (error) {
      if (error instanceof RequestError && error.code === "friend_login_required") {
        lockAccount();
        await refresh();
      }
      setError(errorText(error));
    }
    finally { setBusy(false); }
  };

  const updateAccount = (next: FriendsState) => {
    ++generation.current;
    applyState(next);
  };

  const signOut = () => run(async () => updateAccount(await act<FriendsState>("auth-logout")));
  const changeProfileAgent = (action: string, input: Record<string, string | boolean>) => void run(async () => {
    const profileCode = state?.profile?.code;
    if (!profileCode || !state?.localProfileAgents) return;
    const next = await act<Pick<FriendsState, "localProfileAgents" | "otherProfileAgents">>(action, { ...input, profileCode });
    setState(current => current?.profile?.code === profileCode ? { ...current, ...next } : current);
  });

  const sendMatrixRequest = async (mxid: string) => {
    if (!matrix?.request) throw new Error("加密聊天正在等待连接，请稍后重试");
    await matrix.request(mxid);
    setCandidate(null);
    setQuery("");
    setNotice("已发送好友申请，等待对方接受");
  };

  const search = async (event: FormEvent) => {
    event.preventDefault();
    await run(async () => {
      const value = query.trim();
      setCandidate(null);
      setCardLink("");
      const mxid = matrix && matrixFriendAddress(value);
      if (mxid) { await sendMatrixRequest(mxid); return; }
      if (matrix && !state?.profile) throw new Error("请输入完整的 Matrix ID 或 Matrix 邀请链接");
      if (/^https?:\/\//i.test(value)) {
        const origin = state?.origin || location.origin;
        const target = readFriendShareUrl(value, origin);
        if (!target) throw new Error("请粘贴同一 AgentRoom 好友服务生成的分享链接");
        if (target.kind === "agent") { setOpenedRoom(target); return; }
        if (target.kind === "card") { setCardLink(friendShareUrl(origin, target)); return; }
        const result = await act<{ person: Person }>("preview", { token: target.token });
        setCandidate({ ...result, token: target.token });
      } else {
        setCandidate(await act<Candidate>("lookup", { code: value }));
      }
    });
  };

  const register = async (event: FormEvent) => {
    event.preventDefault();
    await run(async () => {
      registration.current ||= registrationKey(browser);
      const next = await act<FriendsState>("register", { name, clientId: registration.current });
      generation.current++;
      applyState(next);
      if (browser) { try { sessionStorage.removeItem("agentroom.friends.registration"); } catch { /* Storage can be disabled. */ } }
    });
  };

  const request = (person: Candidate) => run(async () => {
    if (matrix?.preferManagedLookup && person.managedMatrixId && !person.token && !person.relationship &&
        !state?.relationships.some(item => item.person.code === person.person.code)) {
      await sendMatrixRequest(person.managedMatrixId);
      return;
    }
    const version = state?.relationships.find(item => item.person.code === person.person.code)?.version || person.relationship?.version || 0;
    const response = person.token ? await act<{ relationship: Relationship }>("join", { token: person.token, version })
      : await act<{ relationship: Relationship }>("request", { code: person.person.code, version });
    const current = browser && readFriendShareHash(location.hash);
    if (current && current.kind === "friend" && current.token === person.token) history.replaceState(history.state, "", location.pathname + location.search);
    setCandidate({ person: person.person, relationship: response.relationship });
    setQuery("");
    setNotice(response.relationship.state === "accepted" ? "你们已经是好友" :
      response.relationship.direction === "incoming" ? "对方也发过申请，可在收到的申请里接受" : "已发送好友申请，等待对方接受");
    await refresh();
  });

  const respond = (item: Relationship, decision: Decision) => run(async () => {
    await act("respond", { code: item.person.code, version: item.version, decision });
    setNotice({ accept: "已添加好友", decline: "已拒绝申请", withdraw: "已撤回申请", remove: "已移除好友" }[decision]);
    setConfirmRemove(null);
    if (decision === "remove" && selected?.code === item.person.code) setSelected(null);
    await refresh();
  });

  const createLink = (existing?: string) => run(async () => {
    const clientId = existing || (inviteKey.current ||= key());
    let result: { link: Invite };
    try { result = await act("invite", { clientId }); }
    catch (error) {
      if (!existing && error instanceof RequestError && error.code === "friend_state_changed") inviteKey.current = null;
      throw error;
    }
    if (!existing) inviteKey.current = null;
    setLink(result.link);
    await refresh();
  });

  const revoke = (current: Invitation) => run(async () => {
    await act("revoke", { inviteId: current.id });
    setLink(null);
    setNotice("邀请链接已撤销");
    await refresh();
  });

  const accepted = state?.relationships.filter(item => item.state === "accepted") || [];
  const incoming = state?.relationships.filter(item => item.state === "pending" && item.direction === "incoming") || [];
  const outgoing = state?.relationships.filter(item => item.state === "pending" && item.direction === "outgoing") || [];
  const candidateState = candidate && (state?.relationships.find(item => item.person.code === candidate.person.code) || candidate.relationship);
  const activeLink = link && state?.invitation?.id === link.id ? link : null;
  const selectedFriend = selected && accepted.find(item => item.person.code === selected.code);
  const profileFriend = viewedProfile && accepted.find(item => item.person.code === viewedProfile);
  const supportsAgentProfiles = state?.profileAgents !== undefined || state?.localProfileAgents !== undefined;
  const signedInAccount = accountOnly && state?.auth?.signedIn;
  const agentToShare = shareAgentId ? sourceAgents.find(agent => agent.id === shareAgentId) : undefined;
  const matrixDirectory = matrix && !accountOnly && !room && !profileFriend && !selectedFriend;
  const addFriend = <form className="friends-field" onSubmit={search}>
    <label htmlFor="friend-search">{matrix ? "添加好友" : "加好友"}</label>
    <div className="friends-row">
      <input id="friend-search" value={query} maxLength={500}
        placeholder={matrix ? state?.profile ? "好友码、邀请链接或 Matrix ID" : "Matrix ID 或邀请链接" : "输入好友码或粘贴分享链接"}
        onChange={event => setQuery(event.target.value)} data-testid="friends-search" />
      <button type="submit" className="friends-button primary" disabled={busy || !query.trim()} data-testid="friends-find">
        {matrix && matrixFriendAddress(query) ? "发送申请" : "查找"}
      </button>
    </div>
  </form>;

  const profileCard = state?.profile && (
    <section className="friends-card" aria-label="我的好友名片" data-testid={signedInAccount ? "friends-account-signed-in" : undefined}>
      {signedInAccount ? <header className="friends-row">
        <div><small>AgentRoom 账号</small><strong>{state.profile.name}</strong></div>
        <button type="button" className="friends-button" disabled={busy} onClick={() => void signOut()} data-testid="friends-account-logout">退出登录</button>
      </header> : <header className="friends-row"><strong>{state.profile.name}</strong><button type="button" className="friends-button" aria-label="刷新好友列表" data-testid="friends-refresh" onClick={() => void refresh()}><RefreshCw size={16} /></button></header>}
      <ShareField label="我的好友码" value={state.profile.code} testId="friends-my-code" onCopied={setNotice} copyOnClick />
      {signedInAccount && <small>对方可以在「加好友」里粘贴好友码查找你。</small>}
      {(!accountOnly || shareProfile) && <>
        {activeLink && <ShareField label="邀请链接" value={activeLink.url} testId="friends-invite-url" onCopied={setNotice} />}
        {state.invitation && <small>邀请有效至 {timestamp(state.invitation.expiresAt)} · 已提交 {state.invitation.claims}/20 份申请</small>}
        <div className="friends-actions">
          {!accountOnly && browser && state.auth?.signedIn && <button type="button" className="friends-text" disabled={busy} onClick={() => void signOut()} data-testid="friends-account-logout">退出登录</button>}
          {state.invitation && state.invitation.revealable !== false && !activeLink && <button type="button" className="friends-button" disabled={busy} onClick={() => void createLink(state.invitation!.id)} data-testid="friends-show-invite"><Link2 size={16} />显示邀请链接</button>}
          <button type="button" className={state.invitation ? "friends-text" : "friends-button"} disabled={busy} onClick={() => void createLink()} data-testid="friends-create-invite">{state.invitation ? "更换链接" : shareProfile ? "分享我的名片" : "生成邀请链接"}</button>
          {state.invitation && <button type="button" className="friends-text" disabled={busy} onClick={() => void revoke(state.invitation!)} data-testid="friends-revoke-invite">撤销链接</button>}
        </div>
      </>}
    </section>
  );
  if (showShareEntry && shareTarget) return <div className="friends-panel">
    <FriendShareEntry target={shareTarget} inviter={candidate?.person.name} macDownloadUrl={state?.macDownloadUrl} onContinue={() => setContinueInBrowser(true)} />
    {error && <p role="alert" className="friends-error" data-testid="friends-error">{error}</p>}
  </div>;

  return <><div className="friends-panel" data-testid="friends-panel">
    {error && <p role="alert" className="friends-error" data-testid="friends-error">{error} <button type="button" className="friends-text" onClick={() => { setError(""); void refresh(); }}>刷新</button></p>}
    {notice && !profileFriend && <p role="status" className="friends-notice" data-testid="friends-notice">{notice}</p>}
    {matrixDirectory && <>
      {(state?.profile || matrix.request) && addFriend}
      {matrix.mxid && <details className="friends-card friends-matrix-invite">
        <summary data-testid="friends-matrix-invite-open">邀请朋友</summary>
        <ShareField label="我的 Matrix 邀请链接" value={matrixFriendLink(matrix.mxid)} testId="friends-matrix-invite" onCopied={setNotice} />
      </details>}
      {matrix.directory}
    </>}
    {!state && !error && <p role="status" className="friends-muted">正在连接好友服务…</p>}
    {state?.enabled === false && !matrix?.mxid && <p className="friends-muted" data-testid="friends-unconfigured">这个工作区尚未连接好友服务。</p>}
    {state?.enabled && !state.profile && <>
      {candidate && <p className="friends-invite-preview" data-testid="friends-invite-preview"><strong>{candidate.person.name}</strong> 邀请你在 AgentRoom 加好友。</p>}
      {state.auth?.required ? <FriendsSignIn<FriendsState> available={state.auth.available} ownerName={ownerName} onSignedIn={updateAccount} /> :
        accountOnly ? <p className="friends-muted">当前好友服务尚未开通账号登录。</p> :
        <form className="friends-card" onSubmit={register}>
          <label className="friends-field">你的显示名称<input value={name} maxLength={64} required onChange={event => setName(event.target.value)} data-testid="friends-name" /></label>
          <button type="submit" className="friends-button primary" disabled={busy || !name.trim()} data-testid="friends-register"><UserPlus size={16} />创建好友名片</button>
        </form>}
    </>}
    {accountOnly && state?.profile && (signedInAccount ? profileCard :
      <p className="friends-muted">当前好友服务尚未开通账号登录。</p>)}
    {!accountOnly && state?.profile && (room ?
      <FriendRoom key={`${state.profile.code}:${room.groupId}:${room.agentId || ""}`} groupId={room.groupId} requestedAgent={room.agentId}
        revision={state.revision} refreshCount={refreshCount} profile={state.profile} browser={browser} sourceAgents={sourceAgents}
        origin={state.origin || (browser ? location.origin : undefined)} shareAgentId={shareAgentId}
        onSwitchAccount={state.auth?.signedIn && room.agentId ? () => void signOut() : undefined}
        back={() => setOpenedRoom(null)} refreshState={refresh} />
      : profileFriend ? <FriendProfile key={`${state.profile.code}:${profileFriend.person.code}`} person={profileFriend.person}
        revision={state.revision} back={() => setViewedProfile(null)} />
      : selectedFriend ? <FriendChat key={`${state.profile.code}:${selectedFriend.person.code}`} profile={state.profile} friend={selectedFriend.person} revision={state.revision} refreshCount={refreshCount} onBack={() => setSelected(null)} /> : <>
      {agentToShare ? <SharedAgentIdentity name={agentToShare.name} owner={state.profile.name}>
        <p>选择或新建好友群，在群内确认可以使用这位 Agent 的账号。</p>
      </SharedAgentIdentity> : matrix ? <details className="friends-card">
        <summary>旧版好友码与邀请</summary>
        {profileCard}
      </details> : profileCard}
      {!matrix && addFriend}
      {cardLink && <p className="friends-card"><a className="friends-button" href={cardLink} data-testid="friends-open-agent-card">打开 Agent 名片</a></p>}
      {candidate && <div className="friends-row friends-result" data-testid="friends-result">
        <span><strong>{candidate.person.name}</strong><small>{candidate.token ? "邀请你加好友" : candidate.person.code}</small></span>
        {candidate.self || candidate.person.code === state.profile.code ? <small>你的名片</small> :
          candidateState?.state === "accepted" ? <div className="friends-actions">
            {supportsAgentProfiles && <button type="button" className="friends-text" data-testid="friends-result-profile" onClick={() => setViewedProfile(candidate.person.code)}>查看名片</button>}
            <button type="button" className="friends-button" onClick={() => setSelected(candidate.person)}><Check size={16} />打开私聊</button>
          </div> :
          candidateState?.state === "pending" ? <small>{candidateState.direction === "incoming" ? "在收到的申请里接受" : "等待对方接受"}</small> :
          <button type="button" className="friends-button primary" disabled={busy} onClick={() => void request(candidate)} data-testid="friends-request">发送好友申请</button>}
      </div>}
      {!!incoming.length && <section className="friends-list" aria-label="收到的申请"><h3>收到的申请</h3>{incoming.map(item => <div key={item.person.code} className="friends-row" data-testid={`friends-incoming-${item.person.code}`}>
        <span><strong>{item.person.name}</strong><small>{item.source === "invite" ? "通过你的邀请链接" : item.person.code}</small></span>
        <div className="friends-actions"><button type="button" className="friends-button primary" disabled={busy} onClick={() => void respond(item, "accept")} data-testid={`friends-accept-${item.person.code}`}>接受</button>
          <button type="button" className="friends-text" disabled={busy} onClick={() => void respond(item, "decline")} data-testid={`friends-decline-${item.person.code}`}>拒绝</button></div>
      </div>)}</section>}
      {!!outgoing.length && <section className="friends-list" aria-label="发出的申请"><h3>等待接受</h3>{outgoing.map(item => <div key={item.person.code} className="friends-row">
        <span><strong>{item.person.name}</strong><small>{item.person.code}</small></span>
        <button type="button" className="friends-text" disabled={busy} onClick={() => void respond(item, "withdraw")} data-testid={`friends-withdraw-${item.person.code}`}>撤回</button>
      </div>)}</section>}
      {state.rooms && <FriendRooms rooms={state.rooms} friends={accepted.map(item => item.person)} open={groupId => setOpenedRoom({ groupId })} refresh={refresh} legacy={Boolean(matrix)} />}
      <section className="friends-list" aria-label="好友列表"><h3>{matrix ? "旧版好友" : "好友"}</h3>
        {accepted.length ? accepted.map(item => <div key={item.person.code} className="friends-row">
          <button type="button" className="friends-person" onClick={() => setSelected(item.person)} data-testid={`friends-open-${item.person.code}`}><strong>{item.person.name}</strong><small>{item.person.code}</small></button>
          {confirmRemove === item.person.code ? <div className="friends-actions"><button type="button" className="friends-text" onClick={() => setConfirmRemove(null)}>取消</button><button type="button" className="friends-button" disabled={busy} onClick={() => void respond(item, "remove")}>确认移除</button></div> :
            <div className="friends-actions">
              {supportsAgentProfiles && <button type="button" className="friends-text" data-testid={`friends-profile-open-${item.person.code}`} onClick={() => setViewedProfile(item.person.code)}>名片</button>}
              <button type="button" className="friends-text" onClick={() => setConfirmRemove(item.person.code)}>移除</button>
            </div>}
        </div>) : <p className="friends-muted">{matrix ? "还没有旧版好友。" : "还没有好友。"}</p>}
      </section>
      {browser && !shareTarget && state.auth?.signedIn && <PairedRunnerPanel key={state.profile.code} />}
    </>)}
  </div>{renderAgentList?.({ publishedAgents: state?.localProfileAgents, otherAgents: state?.otherProfileAgents, busy,
    onToggle: (contactId, visible) => changeProfileAgent("set-local-profile-agent", { contactId, visible }),
    onHide: agentId => changeProfileAgent("hide-published-profile-agent", { agentId }) })}</>;
}
