import { Avatar, friendPersonPortrait } from "./ContactAvatar";
import { sharedAgentPortrait } from "./SharedAgentProfile";
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { Archive, ArrowLeft, ArrowRight, BellOff, Bot, Inbox, Laptop, MessageCircle, Pin, Search, Settings2, Users } from "lucide-react";
import type { FriendsState } from "./Friends";
import type { FriendRoomSummary } from "./FriendsGroups";
import type { Person } from "./SocialProfile";
import { WebAccountSessions } from "./WebAccountSessions";
import { Brand } from "./WebBrand";
import { ReceivedAgentInvitations } from "./ReceivedAgentInvitations";
import { WebOwnedAgentSources } from "./WebOwnedAgentSources";
import { WebOwnedShares } from "./WebOwnedShares";
import { WebFriendRequests } from "./WebFriendRequests";
import { WebConversationOptions } from "./WebConversationOptions";
import { useConversationPreferences } from "./conversation-preferences";
import { useConversationReading } from "./conversation-reading";
import { useReceivedConversations } from "./use-received-conversations";
import { receivedAgentAccess } from "./received-agent-access";
import { receivedAgentResumeHref } from "./received-agent-resume";
import { rememberSharedConversationOpen } from "./shared-conversation-read";
import { useOwnedWorkspaceThreads } from "./use-owned-workspace-threads";
import { readFriendShareUrl } from "./friend-share-links";
import { pairedRunnerSummary, readPairedRunnerCatalog, type PairedRunner } from "./paired-runner-api";
import { webAgentAction, webSessionChanged, type WebAgent } from "./web-agent-api";

const Friends = lazy(() => import("./Friends").then(module => ({ default: module.Friends })));
const PairedRunnerPanel = lazy(() => import("./PairedRunnerPanel").then(module => ({ default: module.PairedRunnerPanel })));
const WebAgentChat = lazy(() => import("./WebAgentChat").then(module => ({ default: module.WebAgentChat })));
const WebOwnedWorkspaceChat = lazy(() => import("./WebOwnedWorkspaceChat").then(module => ({ default: module.WebOwnedWorkspaceChat })));

const navigation = [
  { id: "chats", label: "会话", icon: MessageCircle },
  { id: "requests", label: "请求", icon: Inbox },
  { id: "contacts", label: "联系人", icon: Users },
  { id: "agents", label: "Agent", icon: Bot },
  { id: "settings", label: "设置", icon: Settings2 },
] as const;

type View = (typeof navigation)[number]["id"];
const destinationKinds = ["agent", "runner", "group", "person", "workspace"] as const;
type Destination = (typeof destinationKinds)[number];
type Route = { view: View; thread?: string; fromInbox?: boolean; runnerSetup?: boolean } & Partial<Record<Destination, string>>;
type Catalog = { agents: WebAgent[] };
const newChats: Route = { view: "chats" };

function readRoute(): Route {
  const params = new URLSearchParams(location.search);
  const view = params.get("view");
  if (view === "agents") return { view, runnerSetup: params.get("setup") === "runner" };
  if (view === "requests" || view === "contacts" || view === "settings") return { view };
  for (const kind of destinationKinds) {
    const id = params.get(kind);
    if (id) return { view: "chats", [kind]: id,
      ...(kind === "workspace" && params.has("thread") && { thread: params.get("thread") ?? "", fromInbox: params.get("from") === "inbox" }) };
  }
  return newChats;
}

function routeHref(route: Route) {
  const params = new URLSearchParams();
  if (route.view !== "chats") {
    params.set("view", route.view);
    if (route.view === "agents" && route.runnerSetup) params.set("setup", "runner");
  } else {
    const kind = destinationKinds.find(kind => route[kind]);
    if (kind) params.set(kind, route[kind]!);
    if (kind === "workspace" && route.thread !== undefined) {
      params.set("thread", route.thread);
      if (route.fromInbox) params.set("from", "inbox");
    }
  }
  return params.size ? `/app?${params}` : "/app";
}

function intercept(event: MouseEvent<HTMLAnchorElement>, route: Route, go: (route: Route) => void) {
  if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey || event.button !== 0) return;
  event.preventDefault();
  go(route);
}

export function WebSignedWorkspace({ state, profile, onSessionChanged }: {
  state: FriendsState; profile: Person; onSessionChanged: () => void;
}) {
  const [route, setRoute] = useState(readRoute);
  const receivedResumePinned = useRef(false);
  if (state.receivedAgentResume === true) receivedResumePinned.current = true;
  const receivedAgentResume = receivedResumePinned.current ? true : state.receivedAgentResume;
  useEffect(() => {
    const move = () => setRoute(readRoute());
    window.addEventListener("popstate", move);
    return () => window.removeEventListener("popstate", move);
  }, []);

  const go = (next: Route) => {
    const href = routeHref(next);
    if (`${location.pathname}${location.search}` !== href) history.pushState(null, "", href);
    setRoute(next);
  };

  const [catalog, setCatalog] = useState<Catalog>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [catalogVersion, setCatalogVersion] = useState(0);
  const [runners, setRunners] = useState<PairedRunner[]>();
  const [runnerError, setRunnerError] = useState("");
  const { code } = profile;
  const reload = () => setRevision(current => current + 1);
  const onRead = useCallback(() => setCatalogVersion(current => current + 1), []);
  const inboxOpen = route.view === "chats";

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    let inFlight = false;
    const refresh = async (initial = false) => {
      if (controller.signal.aborted || (!initial && document.hidden) || inFlight) return;
      window.clearTimeout(timer);
      inFlight = true;
      try {
        const result = await webAgentAction<Catalog>(code, "list", {}, controller.signal);
        if (!controller.signal.aborted) { setCatalog(result); setError(""); }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (webSessionChanged(error)) { setCatalog(undefined); onSessionChanged(); }
        setError("暂时无法读取远程 Agent。");
      } finally {
        inFlight = false;
        if (!controller.signal.aborted && inboxOpen) timer = window.setTimeout(() => void refresh(), 8000);
      }
    };
    const wake = () => { if (inboxOpen) void refresh(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    void refresh(true);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [catalogVersion, code, inboxOpen, onSessionChanged, revision]);

  useEffect(() => {
    if (!inboxOpen) return;
    const controller = new AbortController();
    let timer: number | undefined;
    let inFlight = false;
    const refresh = async (initial = false) => {
      if (controller.signal.aborted || (!initial && document.hidden) || inFlight) return;
      window.clearTimeout(timer);
      inFlight = true;
      try {
        const result = await readPairedRunnerCatalog(code, controller.signal);
        if (!controller.signal.aborted) { setRunners(result); setRunnerError(""); }
      } catch (error) {
        if (controller.signal.aborted) return;
        if (webSessionChanged(error)) { onSessionChanged(); return; }
        setRunnerError("暂时无法读取本机 Agent。");
      } finally {
        inFlight = false;
        if (!controller.signal.aborted) timer = window.setTimeout(() => void refresh(), 12000);
      }
    };
    const wake = () => { void refresh(); };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("online", wake);
    void refresh(true);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("online", wake);
    };
  }, [code, inboxOpen, onSessionChanged, revision]);

  const agents = catalog?.agents ?? [];
  const people = [...new Map([
    ...(state.socialContacts ?? []).filter(contact => contact.canMessage).map(contact => [contact.person.code, contact.person] as const),
    ...state.relationships.filter(relationship => relationship.state === "accepted").map(relationship => [relationship.person.code, relationship.person] as const),
  ]).values()];

  return <div className="web-workspace" data-testid="web-workspace">
    <header className="web-topbar">
      <a className="web-home" href="/app" aria-label="AgentRoom 首页" onClick={event => intercept(event, newChats, go)}><Brand /></a>
      <nav aria-label="工作区导航" className="web-nav">
        {navigation.map(({ id, label, icon: Icon }) => <a key={id} href={routeHref({ view: id })} onClick={event => intercept(event, { view: id }, go)}
          aria-current={route.view === id ? "page" : undefined} data-testid={`web-nav-${id}`}><Icon size={18} aria-hidden="true" /><span>{label}</span></a>)}
      </nav>
      <a className="web-account-link" href={routeHref({ view: "settings" })} aria-label={`${profile.name}，账号设置`}
        data-testid="web-account-profile-link"
        onClick={event => intercept(event, { view: "settings" }, go)}><span aria-hidden="true">{Array.from(profile.name).slice(0, 1).join("") || "我"}</span><strong>{profile.name}</strong></a>
    </header>
    <Suspense fallback={<p className="web-view-loading" role="status">正在打开页面…</p>}>{inboxOpen && <ConversationWorkspace route={route} profile={profile}
      agents={agents} people={people} rooms={state.rooms ?? []} friendInbox={state.friendInbox} receivedConversations={state.receivedConversations}
      receivedAgentResume={receivedAgentResume}
      receivedAgentExcerpt={state.receivedAgentExcerpt}
      ownedAgentThreads={state.ownedAgentThreads}
      runners={runners ?? []} loadingAgents={!catalog && !error} loadingRunners={!runners && !runnerError}
      error={error} runnerError={runnerError} go={go} onReload={reload} onRead={onRead} onSessionChanged={onSessionChanged} />}
    {route.view === "requests" && <WebFriendRequests actorCode={code} onSessionChanged={onSessionChanged} />}
    {route.view === "contacts" && <main className="web-page" data-testid="web-contacts">
      <div className="web-page-inner"><header className="web-page-header"><h1>联系人</h1></header>
        <section className="friends-panel web-received-agents"><ReceivedAgentInvitations actorCode={code} revision={state.revision} receivedAgentResume={receivedAgentResume} /></section>
        <Friends browser webWorkspace={{ onOpenChat: person => go({ view: "chats", person: person.code }), onOpenGroup: group => go({ view: "chats", group }) }} />
      </div>
    </main>}
    {route.view === "agents" && <main className="web-page" data-testid="web-agents">
      <div className="web-page-inner">
        <header className="web-page-header"><h1>Agent</h1></header>
        <section className="friends-panel web-runner-area" aria-label="本机 Agent"><PairedRunnerPanel key={String(Boolean(route.runnerSetup))} initiallyExpanded
          initiallySetupOpen={route.runnerSetup} accountScope={code}
          onOpenConversation={runner => go({ view: "chats", runner })} onSessionChanged={onSessionChanged} /></section>
        <WebOwnedAgentSources actorCode={code} onSessionChanged={onSessionChanged}
          onOpenChat={(sourceId, agentId) => go({ view: "chats", workspace: `${sourceId}.${agentId}` })} />
        {state.cardOwnedShares && <WebOwnedShares actorCode={code} revision={state.revision} onSessionChanged={onSessionChanged} />}
        <section className="web-agent-catalog" aria-label="远程 Agent">
          <header><h2>远程 Agent</h2><button type="button" className="web-button" onClick={reload}>刷新</button></header>
          {error && <p className="web-action-error" role="alert">{error}</p>}
          {!catalog && !error && <p role="status">正在读取 Agent…</p>}
          {catalog && !agents.length && <p>当前账号没有可用的远程 Agent。</p>}
          {!!agents.length && <ul>{agents.map(agent => <li key={agent.id}><a href={routeHref({ view: "chats", agent: agent.id })}
            data-testid="web-agent-open" data-agent-id={agent.id} onClick={event => intercept(event, { view: "chats", agent: agent.id }, go)}>
            <span className="web-identity"><Bot size={20} aria-hidden="true" /></span>
            <span><strong>{agent.name}</strong>{agent.description && <small>{agent.description}</small>}</span><ArrowRight size={17} aria-hidden="true" />
          </a></li>)}</ul>}
        </section>
      </div>
    </main>}
    {route.view === "settings" && <main className="web-page" data-testid="web-settings">
      <div className="web-page-inner"><header className="web-page-header"><h1>账号设置</h1></header>
        {state.matrixWebOrigin && <section className="web-session-list">
          <header><h2>加密会话</h2><a className="web-button" href={state.matrixWebOrigin} target="_blank" rel="noopener noreferrer"
            data-testid="web-matrix-open">打开 Matrix <ArrowRight size={15} aria-hidden="true" /></a></header>
        </section>}
        <Friends browser accountOnly shareProfile webWorkspace={{}} />
        <WebAccountSessions actorCode={code} boundSessionRevocation={state.boundSessionRevocation} onSessionChanged={onSessionChanged} />
      </div>
    </main>}</Suspense>
  </div>;
}

type InboxRow = { id: string; name: string; description?: string; status?: string; unreadCount?: number; unread?: boolean;
  readSequence?: number; symbol: ReactNode; preferenceKey?: string; href?: string; route?: Route };
type InboxKind = Destination | "shared";

function ConversationWorkspace({ route, profile, agents, people, rooms, friendInbox, receivedConversations, receivedAgentResume, receivedAgentExcerpt, ownedAgentThreads, runners, loadingAgents, loadingRunners, error, runnerError, go, onReload, onRead, onSessionChanged }: {
  route: Route; profile: Person; agents: WebAgent[]; people: Person[]; rooms: FriendRoomSummary[]; runners: PairedRunner[];
  friendInbox?: FriendsState["friendInbox"];
  receivedConversations?: FriendsState["receivedConversations"];
  receivedAgentResume?: true;
  receivedAgentExcerpt?: true;
  ownedAgentThreads?: FriendsState["ownedAgentThreads"];
  loadingAgents: boolean; loadingRunners: boolean; error: string; runnerError: string; go: (route: Route) => void;
  onReload: () => void; onRead: () => void; onSessionChanged: () => void;
}) {
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const organization = useConversationPreferences(profile.code);
  const reading = useConversationReading(profile.code);
  const pendingReadOpen = useRef<{ key: string; ready: () => Promise<boolean> }>(undefined);
  const conversationReady = useCallback((key: string) => {
    const pending = pendingReadOpen.current;
    if (pending?.key !== key) return;
    pendingReadOpen.current = undefined;
    void pending.ready();
  }, []);
  const shared = useReceivedConversations(profile.code, receivedConversations);
  const owned = useOwnedWorkspaceThreads(profile.code, ownedAgentThreads);
  const preferenceFor = (row: InboxRow) => row.preferenceKey ? organization.preferences?.get(row.preferenceKey) : undefined;
  const readKey = (kind: InboxKind, row: InboxRow) => {
    const key = kind === "agent" ? `agent/${row.id}` : row.preferenceKey;
    return reading.available(key) ? key : undefined;
  };
  const manualUnread = (kind: InboxKind, row: InboxRow) => reading.read(readKey(kind, row))?.manualUnread === true;
  const hasUnread = (kind: InboxKind, row: InboxRow) => Boolean(row.unread || row.unreadCount || manualUnread(kind, row));
  const term = query.trim().toLocaleLowerCase();
  const agent = agents.find(agent => agent.id === route.agent);
  const person = people.find(person => person.code === route.person);
  const [, workspaceSource, workspaceAgent] = route.workspace?.match(/^([A-Za-z0-9_-]{1,128})\.([A-Za-z0-9_-]{1,128})$/) ?? [];
  const hasSelection = destinationKinds.some(kind => route[kind]);
  const back = () => { pendingReadOpen.current = undefined; go(newChats); };
  const openGroup = (group: string) => go({ view: "chats", group });
  const unreadPeople = new Set(friendInbox?.direct.filter(item => item.unread).map(item => item.code));
  const unreadGroups = new Set(friendInbox?.groupUnread);
  const sections: { kind: InboxKind; title: string; rows: InboxRow[] }[] = [
    { kind: "agent", title: "远程 Agent", rows: agents.map(agent => ({ ...agent, symbol: <Bot size={19} aria-hidden="true" /> })) },
    { kind: "runner", title: "本机 Agent", rows: runners.map(runner => ({ id: runner.id, name: runner.name, description: pairedRunnerSummary(runner),
      status: runner.status, symbol: <Laptop size={19} aria-hidden="true" /> })) },
    { kind: "workspace", title: "我的工作区", rows: owned.threads.map(item => ({
      id: item.id, name: item.title, description: item.online ? item.sourceName : `${item.sourceName} · 离线`,
      preferenceKey: `workspace/${item.sourceId}/${item.id}`, status: item.online ? "online" : "offline",
      readSequence: item.readSequence,
      unreadCount: reading.unreadCount(`workspace/${item.sourceId}/${item.id}`, item.readSequence, item.readBaseline),
      route: { view: "chats", workspace: `${item.sourceId}.${item.agentId}`, thread: item.id, fromInbox: true },
      symbol: <Bot size={19} aria-hidden="true" />,
    })) },
    { kind: "group", title: "好友群", rows: rooms.map(room => ({ id: room.id, name: room.title,
      preferenceKey: room.membership === "joined" ? `group/${room.id}` : undefined,
      description: room.membership === "invited" ? "待接受邀请" : undefined, status: room.membership,
      unread: room.membership === "joined" && unreadGroups.has(room.id), symbol: room.avatarMembers?.length ? <Avatar group members={room.avatarMembers.map(code => friendPersonPortrait(code))} size="small" /> : <Users size={19} aria-hidden="true" /> })) },
    { kind: "person", title: "联系人", rows: people.map(person => ({ id: person.code, name: person.name,
      preferenceKey: `direct/${person.code}`,
      unread: unreadPeople.has(person.code), symbol: <Avatar contact={friendPersonPortrait(person.code, person.name)} size="small" /> })) },
    { kind: "shared", title: "与我共享", rows: shared.chats.flatMap(item => {
      const link = readFriendShareUrl(item.url, location.origin);
      if (link?.kind !== "card") return [];
      const { action } = receivedAgentAccess(item, Date.now());
      const href = receivedAgentResumeHref(item.conversationId, action, item.url, receivedAgentResume);
      if (!href) return [];
      return [{ id: item.conversationId, name: item.agent.name, description: item.owner.name, href, readSequence: item.readSequence,
        unread: (reading.unreadCount(`shared/${item.conversationId}`, item.readSequence, item.readBaseline) ?? 0) > 0,
        preferenceKey: `shared/${item.conversationId}`, symbol: <Avatar contact={sharedAgentPortrait(item.agent)} size="small" /> }];
    }) },
  ];
  const hasArchive = sections.some(section => section.rows.some(row => preferenceFor(row)?.archived)) ||
    [...organization.preferences?.values() ?? []].some(preference => preference.archived &&
      (preference.key.startsWith("shared/") || owned.hasMore && preference.key.startsWith("workspace/")));
  const matches = sections.map(section => ({ ...section, rows: section.rows.filter(row =>
    archived === Boolean(preferenceFor(row)?.archived) && (!unreadOnly || hasUnread(section.kind, row)) &&
    `${row.name} ${row.description ?? ""}`.toLocaleLowerCase().includes(term)),
  }));
  const pinned = matches.flatMap(({ kind, rows }) => rows.filter(row => preferenceFor(row)?.pinned).map(row => ({ kind, row })));
  const recent = matches.map(section => ({ ...section, rows: section.rows.filter(row => !preferenceFor(row)?.pinned) }))
    .filter(section => section.rows.length > 0);

  const renderRow = (kind: InboxKind, row: InboxRow) => {
    const next: Route | undefined = kind === "shared" ? undefined : row.route ?? { view: "chats", [kind]: row.id };
    const active = kind === "workspace" ? route.workspace === next?.workspace && route.thread === row.id
      : kind !== "shared" && route[kind] === row.id;
    const preference = preferenceFor(row);
    const key = readKey(kind, row);
    const marked = manualUnread(kind, row);
    const openOptions = (element: HTMLElement) => {
      const options = element.querySelector<HTMLDetailsElement>(":scope > details");
      if (!options) return false;
      options.open = true;
      (options.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? options.querySelector("summary"))?.focus();
      return true;
    };
    return <li key={row.preferenceKey ?? kind + "/" + row.id} className="web-inbox-row" data-testid="web-conversation-row"
      onContextMenu={event => { if (openOptions(event.currentTarget)) event.preventDefault(); }}
      onKeyDown={event => {
        if ((event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) && openOptions(event.currentTarget)) event.preventDefault();
      }}><a href={next ? routeHref(next) : row.href} data-testid={`web-${kind === "person" ? "friend" : kind}-conversation`}
      data-agent-id={kind === "agent" ? row.id : undefined} data-group-id={kind === "group" ? row.id : undefined}
      data-runner-id={kind === "runner" ? row.id : undefined} data-status={row.status}
      data-thread-id={kind === "workspace" ? row.id : undefined}
      aria-label={row.unread || row.unreadCount || marked || preference?.muted ? `${row.name}${row.unreadCount ? `，${row.unreadCount} 条未读消息` : row.unread ? "，未读消息" : ""}${marked ? "，已标为未读" : ""}${preference?.muted ? "，已静音" : ""}` : undefined}
      aria-current={active ? "page" : undefined} onClick={event => {
        if (next) {
          intercept(event, next, destination => {
            if (!active) {
              const ready = reading.prepareOpen(key);
              pendingReadOpen.current = key && ready ? { key, ready } : undefined;
            }
            go(destination);
          });
        } else if (row.href && marked && !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey && event.button === 0) {
          const version = reading.read(key)?.version;
          if (version) rememberSharedConversationOpen(row.id, version);
        }
      }}>
      <span className={`web-identity${kind === "person" ? " web-person-mark" : ""}`} aria-hidden="true">{row.symbol}</span>
      <span><span className="web-inbox-title"><strong>{row.name}</strong>
        {preference?.pinned && <Pin size={13} aria-label="已置顶" data-testid="web-chat-pinned" />}
        {preference?.muted && <BellOff size={13} aria-hidden="true" data-testid="web-chat-muted" />}
        {row.unread && <span className="web-friends-unread-dot" data-testid="web-friends-unread" aria-hidden="true" />}
        {marked && !row.unread && !row.unreadCount && <span className="web-friends-unread-dot" data-testid="web-manual-unread" aria-hidden="true" />}
        {Boolean(row.unreadCount) && <span className="web-unread-badge" data-testid="web-agent-unread"
        aria-label={`${row.unreadCount} 条未读结果`}>{row.unreadCount! > 99 ? "99+" : row.unreadCount}</span>}</span>{row.description && <small>{row.description}</small>}</span>
    </a><WebConversationOptions organization={organization} conversation={row.preferenceKey} title={row.name}
      reading={key ? { unread: hasUnread(kind, row), pending: reading.pending.has(key), toggle: () => {
        void reading.mark(key, !hasUnread(kind, row), row.readSequence).then(saved => {
          if (saved && kind === "agent") onRead();
        });
      } } : undefined} /></li>;
  };

  return <main className="web-conversations" data-detail={hasSelection || undefined} data-testid="web-conversations">
    <aside className="web-inbox" aria-label={archived ? "已归档会话" : "会话列表"}>
      <header className="web-inbox-header">
        <h1>{archived ? "已归档" : "会话"}</h1>
        <label className="web-search"><Search size={17} aria-hidden="true" />
          <input type="search" aria-label="搜索会话" placeholder="搜索会话" data-testid="web-conversation-search" value={query} onChange={event => setQuery(event.target.value)} />
        </label>
        <button className="web-button web-archive-toggle" type="button" data-testid="web-chat-filter-unread"
          aria-pressed={unreadOnly} onClick={() => setUnreadOnly(current => !current)}>未读</button>
        {(hasArchive || archived) && <button className="web-button web-archive-toggle" type="button"
          data-testid="web-chat-archive" aria-pressed={archived} onClick={() => setArchived(current => !current)}>
          <Archive size={16} aria-hidden="true" />{archived ? "全部会话" : "已归档"}
        </button>}
      </header>
      <div className="web-inbox-items">
        {(loadingAgents || loadingRunners) && <p role="status">正在读取 Agent…</p>}
        {(error || runnerError) && <div className="web-inline-status" role="alert">{[error, runnerError].filter(Boolean).join(" ")}
          <button type="button" className="web-button" onClick={onReload}>重试</button></div>}
        {organization.error && <p role="alert">{organization.error}</p>}
        {reading.error && <p role="alert">{reading.error}</p>}
        {shared.error && <p role="alert">{shared.error}</p>}
        {owned.error && <p role="alert">{owned.error}</p>}
        {!loadingAgents && !loadingRunners && !error && !runnerError && pinned.length === 0 && recent.length === 0 &&
          <p>{term ? "没有匹配的会话。" : unreadOnly ? "没有未读会话。" : archived ? "没有归档会话。" : "你可从 Agent 或联系人开始新会话。"}</p>}
        {pinned.length > 0 && <section aria-label="置顶会话" data-testid="web-chat-pinned-section"><h2>置顶</h2>
          <ul>{pinned.map(({ kind, row }) => renderRow(kind, row))}</ul>
        </section>}
        {recent.map(({ kind, title, rows }) => <section key={kind}><h2>{title}</h2>
          <ul>{rows.map(row => renderRow(kind, row))}</ul>
        </section>)}
        {shared.hasMore && <button className="web-button" type="button" data-testid="web-shared-conversations-more"
          onClick={shared.loadMore}>更多共享会话</button>}
        {owned.hasMore && <button className="web-button" type="button" data-testid="web-owned-conversations-more"
          onClick={owned.loadMore}>{owned.error ? "重试加载工作区会话" : "更多工作区会话"}</button>}
      </div>
    </aside>
    <div className="web-conversation-detail">
      {agent ? <WebAgentChat key={agent.id} agent={agent} actorCode={profile.code} onClose={back} onRead={onRead}
        onConversationReady={conversationReady} onSessionChanged={onSessionChanged} /> :
        workspaceSource && workspaceAgent ? <WebOwnedWorkspaceChat key={JSON.stringify([profile.code, route.workspace, route.thread])} actorCode={profile.code}
          sourceId={workspaceSource} agentId={workspaceAgent} initialThreadId={route.thread} returnToInbox={route.fromInbox}
          onClose={route.fromInbox ? back : () => go({ view: route.thread === undefined ? "agents" : "requests" })}
          excerptTargets={receivedAgentExcerpt ? shared : undefined}
          onConversationReady={conversationReady}
          onSessionChanged={onSessionChanged} /> :
        person ? <div className="web-conversation-pane web-friend-chat"><Friends key={person.code} browser initialChat={{ actorCode: profile.code, person }}
          onConversationReady={conversationReady} webWorkspace={{ onCloseChat: back }} /></div> :
        route.group ? <section className="web-conversation-pane web-group-chat" aria-label="好友群会话" data-testid="web-group-chat"><Friends key={route.group} browser
          onConversationReady={conversationReady} webWorkspace={{ groupId: route.group, onOpenGroup: openGroup, onCloseChat: back }} /></section> :
        route.runner ? <section className="web-conversation-pane web-runner-chat" aria-label="本机 Agent 会话" data-testid="web-runner-chat">
          <button type="button" className="web-button" aria-label="返回会话列表" data-testid="web-chat-back" onClick={back}><ArrowLeft size={16} aria-hidden="true" />会话</button>
          <div className="friends-panel"><PairedRunnerPanel key={route.runner} accountScope={profile.code} conversationId={route.runner} onSessionChanged={onSessionChanged} /></div>
        </section> :
        hasSelection ? <div className="web-empty">
          <p role="status">{route.agent && loadingAgents ? "正在读取 Agent…" : route.agent && error ? error : "这个会话当前不可用。"}</p>
          {route.agent && error && <button type="button" className="web-button" onClick={onReload}>重试</button>}
          <button type="button" className="web-button" onClick={back}>返回会话列表</button>
        </div> : <div className="web-empty">
          <div className="web-empty-icon"><MessageCircle size={28} aria-hidden="true" /></div>
          <h2>开始一段会话</h2>
          <p>从列表选择会话，或查看可用的 Agent。</p>
          <a className="web-button web-primary" href={routeHref({ view: "agents" })} onClick={event => intercept(event, { view: "agents" }, go)}>查看 Agent <ArrowRight size={16} aria-hidden="true" /></a>
        </div>}
    </div>
  </main>;
}
