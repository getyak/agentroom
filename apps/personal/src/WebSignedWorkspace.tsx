import { lazy, Suspense, useEffect, useState, type MouseEvent } from "react";
import { ArrowRight, Bot, MessageCircle, Search, Settings2, Users } from "lucide-react";
import type { FriendsState } from "./Friends";
import type { Person } from "./SocialProfile";
import { WebAccountSessions } from "./WebAccountSessions";
import { Brand } from "./WebBrand";
import { webAgentAction, webSessionChanged, type WebAgent } from "./web-agent-api";

const Friends = lazy(() => import("./Friends").then(module => ({ default: module.Friends })));
const PairedRunnerPanel = lazy(() => import("./PairedRunnerPanel").then(module => ({ default: module.PairedRunnerPanel })));
const WebAgentChat = lazy(() => import("./WebAgentChat").then(module => ({ default: module.WebAgentChat })));

const navigation = [
  { id: "chats", label: "会话", icon: MessageCircle },
  { id: "contacts", label: "联系人", icon: Users },
  { id: "agents", label: "Agent", icon: Bot },
  { id: "settings", label: "设置", icon: Settings2 },
] as const;

type View = (typeof navigation)[number]["id"];
type Route = { view: View; agent?: string; person?: string };
type Catalog = { agents: WebAgent[] };
const newChats: Route = { view: "chats" };

function readRoute(): Route {
  const params = new URLSearchParams(location.search);
  const view = params.get("view");
  if (view === "agents" || view === "contacts" || view === "settings") return { view };
  const agent = params.get("agent");
  const person = params.get("person");
  return { view: "chats", ...(agent ? { agent } : person ? { person } : {}) };
}

function routeHref(route: Route) {
  const params = new URLSearchParams();
  if (route.view !== "chats") params.set("view", route.view);
  else if (route.agent) params.set("agent", route.agent);
  else if (route.person) params.set("person", route.person);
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
  const { code } = profile;
  const reload = () => setRevision(current => current + 1);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void webAgentAction<Catalog>(code, "list", {}, controller.signal).then(result => {
      if (!controller.signal.aborted) setCatalog(result);
    }).catch(error => {
      if (controller.signal.aborted) return;
      if (webSessionChanged(error)) { setCatalog(undefined); onSessionChanged(); }
      setError("暂时无法读取远程 Agent。");
    });
    return () => controller.abort();
  }, [code, onSessionChanged, revision]);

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
          aria-current={route.view === id ? "page" : undefined} data-testid={`web-nav-${id}`}><Icon size={18} aria-hidden="true" />{label}</a>)}
      </nav>
      <a className="web-account-link" href={routeHref({ view: "settings" })} aria-label={`${profile.name}，账号设置`}
        onClick={event => intercept(event, { view: "settings" }, go)}><span aria-hidden="true">{Array.from(profile.name).slice(0, 1).join("") || "我"}</span><strong>{profile.name}</strong></a>
    </header>
    <Suspense fallback={<p className="web-view-loading" role="status">正在打开页面…</p>}>{route.view === "chats" && <ConversationWorkspace route={route} profile={profile} agents={agents} people={people} loading={!catalog && !error} error={error}
      go={go} onReload={reload} onSessionChanged={onSessionChanged} />}
    {route.view === "contacts" && <main className="web-page" data-testid="web-contacts">
      <div className="web-page-inner"><header className="web-page-header"><h1>联系人</h1></header>
        <Friends browser webWorkspace={{ onOpenChat: person => go({ view: "chats", person: person.code }) }} />
      </div>
    </main>}
    {route.view === "agents" && <main className="web-page" data-testid="web-agents">
      <div className="web-page-inner">
        <header className="web-page-header"><h1>Agent</h1></header>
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
        <section className="friends-panel web-runner-area" aria-label="本机 Agent"><PairedRunnerPanel initiallyExpanded accountScope={code} /></section>
      </div>
    </main>}
    {route.view === "settings" && <main className="web-page" data-testid="web-settings">
      <div className="web-page-inner"><header className="web-page-header"><h1>账号设置</h1></header>
        <Friends browser accountOnly shareProfile webWorkspace={{}} />
        <WebAccountSessions actorCode={code} onSessionChanged={onSessionChanged} />
      </div>
    </main>}</Suspense>
  </div>;
}

function ConversationWorkspace({ route, profile, agents, people, loading, error, go, onReload, onSessionChanged }: {
  route: Route; profile: Person; agents: WebAgent[]; people: Person[]; loading: boolean; error: string; go: (route: Route) => void;
  onReload: () => void; onSessionChanged: () => void;
}) {
  const [query, setQuery] = useState("");
  const term = query.trim().toLocaleLowerCase();
  const visibleAgents = agents.filter(agent => `${agent.name} ${agent.description ?? ""}`.toLocaleLowerCase().includes(term));
  const visiblePeople = people.filter(person => person.name.toLocaleLowerCase().includes(term));
  const agent = agents.find(agent => agent.id === route.agent);
  const person = people.find(person => person.code === route.person);
  const hasSelection = Boolean(route.agent || route.person);
  const back = () => go(newChats);

  return <main className="web-conversations" data-detail={hasSelection || undefined} data-testid="web-conversations">
    <aside className="web-inbox" aria-label="会话列表">
      <header className="web-inbox-header">
        <h1>会话</h1>
        <label className="web-search"><Search size={17} aria-hidden="true" />
          <input type="search" aria-label="搜索会话" placeholder="搜索会话" data-testid="web-conversation-search" value={query} onChange={event => setQuery(event.target.value)} />
        </label>
      </header>
      <div className="web-inbox-items">
        {loading && <p role="status">正在读取 Agent…</p>}
        {error && <div className="web-inline-status" role="alert">{error}<button type="button" className="web-button" onClick={onReload}>重试</button></div>}
        {term && !loading && !visibleAgents.length && !visiblePeople.length && <p>没有匹配的会话。</p>}
        {!term && !loading && !error && !agents.length && !people.length && <p>你可从 Agent 或联系人开始新会话。</p>}
        {!!visibleAgents.length && <section><h2>Agent</h2><ul>{visibleAgents.map(agent => {
          const next: Route = { view: "chats", agent: agent.id };
          return <li key={agent.id}><a href={routeHref(next)} data-testid="web-agent-conversation" data-agent-id={agent.id}
            aria-current={route.agent === agent.id ? "page" : undefined} onClick={event => intercept(event, next, go)}>
            <span className="web-identity"><Bot size={19} aria-hidden="true" /></span><span><strong>{agent.name}</strong>{agent.description && <small>{agent.description}</small>}</span>
          </a></li>;
        })}</ul></section>}
        {!!visiblePeople.length && <section><h2>联系人</h2><ul>{visiblePeople.map(person => {
          const next: Route = { view: "chats", person: person.code };
          return <li key={person.code}><a href={routeHref(next)} data-testid="web-friend-conversation" aria-current={route.person === person.code ? "page" : undefined}
            onClick={event => intercept(event, next, go)}>
            <span className="web-identity web-person-mark" aria-hidden="true">{Array.from(person.name).slice(0, 1).join("")}</span><span><strong>{person.name}</strong></span>
          </a></li>;
        })}</ul></section>}
      </div>
    </aside>
    <div className="web-conversation-detail">
      {agent ? <WebAgentChat key={agent.id} agent={agent} actorCode={profile.code} onClose={back} onSessionChanged={onSessionChanged} /> :
        person ? <div className="web-friend-chat"><Friends key={person.code} browser initialChat={{ actorCode: profile.code, person }} webWorkspace={{ onCloseChat: back }} /></div> :
        hasSelection ? <div className="web-empty">
          <p role="status">{route.agent && loading ? "正在读取 Agent…" : route.agent && error ? error : "这个会话当前不可用。"}</p>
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
