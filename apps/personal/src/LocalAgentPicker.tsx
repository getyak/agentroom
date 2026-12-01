import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Bot, ChevronRight, Laptop, Loader2, RefreshCw, Search, UserPlus, UserRound, X } from "lucide-react";
import { api, key } from "./api";
import { Avatar } from "./ContactAvatar";
import { contactDisplayName } from "./contact-directory.mjs";
import { localAgentChoices, type LocalAgentChoice } from "./local-agent-choices.mjs";
import { AssistantCatalogStatus, AssistantDetails, AssistantInstallStatus, AssistantManagement, useAssistantManagement } from "./AssistantManagement";
import type { Contact, Integrations } from "./types";
import "./local-agent-picker.css";

export type AgentPickerTab = "local" | "discover";

export function LocalAgentPicker({ onAdded, onOpen, onConnect, onConfigure, onCustomize, onFriends, recentContactIds = [], initialTab = "local" }: {
  onAdded: () => Promise<void>; onOpen: (contact: Contact) => Promise<void>; onConnect: () => void;
  onConfigure?: (contact: Contact) => void; onCustomize?: (kind: "agent" | "human") => void; recentContactIds?: readonly string[];
  onFriends?: () => void;
  initialTab?: AgentPickerTab;
}) {
  const [tab, setTab] = useState<AgentPickerTab>(initialTab);
  const [search, setSearch] = useState("");
  const searchInput = useRef<HTMLInputElement>(null);
  const [inventory, setInventory] = useState<Integrations | null>(null);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState("");
  const [loadError, setLoadError] = useState(""), [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);
  const alive = useRef(true), action = useRef(false), sequence = useRef(0);
  const pending = useRef(new Map<string, string>());
  const load = useCallback(async (force = false) => {
    if (action.current) return;
    const version = ++sequence.current;
    setLoading(true); setLoadError("");
    try {
      const next = await api<Integrations>(force ? "/integrations/refresh" : "/integrations", force ? {} : undefined);
      const people = await api<{ contacts: Contact[] }>("/contacts");
      if (!alive.current || version !== sequence.current) return;
      setInventory(next); setContacts(people.contacts);
    } catch (e) { if (alive.current && version === sequence.current) setLoadError(e instanceof Error ? e.message : "暂时无法检查本机助手"); }
    finally { if (alive.current && version === sequence.current) setLoading(false); }
  }, []);
  const installed = useCallback(() => load(true), [load]);
  const management = useAssistantManagement(installed);
  useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; sequence.current++; }; }, [load]);

  const open = async (choice: LocalAgentChoice) => {
    if (action.current || loading || loadError || choice.state !== "ready" || !choice.contact) return;
    action.current = true; setBusy(choice.agent.id); setActionError(null);
    try {
      let saved = choice.contact;
      if (!choice.added) {
        let clientId = pending.current.get(choice.agent.id);
        if (!clientId) { clientId = key(); pending.current.set(choice.agent.id, clientId); }
        const result = await api<{ contacts: Contact[] }>("/contacts/local", { agentIds: [choice.agent.id], clientId });
        const adopted = result.contacts.find(person => person.id === saved.id);
        if (!adopted) throw new Error("尚未确认添加结果，请重新检查后重试。");
        saved = adopted;
        if (!alive.current) return;
        setContacts(previous => previous.map(person => person.id === saved.id ? saved : person));
      }
      if (saved.availability !== "ready" || saved.configurationError) throw new Error("助手配置已变化，请重新检查后继续。");
      await onAdded();
      if (alive.current) await onOpen(saved);
    } catch (e) { if (alive.current) setActionError({ id: choice.agent.id, message: e instanceof Error ? e.message : "暂时无法打开聊天，请重试。" }); }
    finally { action.current = false; if (alive.current) setBusy(""); }
  };
  const choices = localAgentChoices(inventory, contacts, recentContactIds);
  const query = search.trim().toLocaleLowerCase();
  const matching = choices.filter(({ agent, contact }) => [agent.name, contact && contactDisplayName(contact),
    contact?.name, contact?.sourceName, contact?.providerName, contact?.handle, contact?.description].join(" ").toLocaleLowerCase().includes(query));
  const ready = matching.filter(choice => choice.state === "ready");
  const setup = matching.filter(choice => choice.state === "setup");
  const unsupported = matching.filter(choice => choice.state === "unsupported");
  const entryFor = (id: string) => management.catalog?.entries.find(item => item.localAgentId === id);
  const visibleUnsupported = unsupported.filter(choice => {
    const entry = entryFor(choice.agent.id);
    return query || choice.added || entry && (management.busyFor(entry.id) || management.uncertain.includes(entry.id) || Boolean(management.actionErrors[entry.id]));
  });
  const other = unsupported.filter(choice => !visibleUnsupported.includes(choice));
  const blocked = loading || Boolean(loadError) || Boolean(busy);
  const selectLocal = (localAgentId?: string) => {
    const choice = choices.find(item => item.agent.id === localAgentId);
    if (choice?.state === "ready") { void open(choice); return; }
    setTab("local"); setSearch(""); void load(true);
  };
  const renderChoice = (choice: LocalAgentChoice) => {
    const { agent, contact, added, state, status, reason } = choice;
    const name = contact ? contactDisplayName(contact) : agent.name;
    const model = contact?.execution?.model || (contact?.configuration?.modelMode === "fixed" ? contact.configuration.model : contact?.profile?.defaults.model || agent.profile?.defaults.model);
    const entry = entryFor(agent.id);
    const actionLabel = state === "ready" ? added ? "打开聊天" : "添加并聊天" : status === "需要登录" ? "去登录" : "检查配置";
    return <article className="im-local-candidate" key={agent.id} data-testid={`im-local-candidate-${agent.id}`}>
      <div className="im-local-candidate-main">
        <Avatar contact={contact || { kind: "agent", name, color: "blue", avatarAgent: agent.id }} />
        <div className="im-local-copy"><div className="im-local-name"><strong>{name}</strong>{reason && <span>{reason}</span>}</div>
          <small>{[status, model].filter(Boolean).join(" · ")}</small>
        </div>
        <button type="button" className={choice === ready[0] && !added ? "im-primary" : "im-secondary"} data-testid={`im-local-action-${agent.id}`} disabled={blocked} onClick={() => state === "ready" ? void open(choice) : contact?.configurationError && onConfigure ? onConfigure(contact) : onConnect()} aria-label={`${actionLabel}：${name}`}>
          {busy === agent.id ? <><Loader2 size={14} className="working" /><span>正在打开…</span></> : <><span>{actionLabel}</span>{state === "ready" ? <ChevronRight size={14} /> : <ArrowUpRight size={14} />}</>}
        </button>
      </div>
      {entry ? <div className="im-local-management"><AssistantInstallStatus entry={entry} management={management} compact /><AssistantDetails entry={entry} displayName={name} /></div> : agent.version && <p className="im-local-version">v{agent.version}</p>}
      {actionError?.id === agent.id && <p className="im-error" role="alert">{actionError.message}</p>}
    </article>;
  };
  const renderUnsupported = ({ agent, contact, status }: LocalAgentChoice) => {
    const entry = entryFor(agent.id);
    const name = contact ? contactDisplayName(contact) : agent.name;
    return <div key={agent.id} className="im-local-unsupported" data-testid={`im-local-candidate-${agent.id}`}>
      <Avatar size="small" contact={contact || { kind: "agent", name, color: "blue", avatarAgent: agent.id }} />
      <span>{name}<small>{status}</small>{entry && <AssistantInstallStatus entry={entry} management={management} compact />}</span>
    </div>;
  };
  return <section className="im-local-picker" data-testid="im-local-picker" aria-busy={loading || Boolean(busy)}>
    <div className="im-local-toolbar">
      <header><div><Laptop size={17} aria-hidden="true" /><h3>找到你的下一位伙伴</h3></div><button type="button" className="im-icon" data-testid="im-local-refresh" aria-label="重新检查本机助手" disabled={loading || Boolean(busy)} onClick={() => { void load(true); void management.reload(true); }}><RefreshCw size={16} className={loading ? "working" : ""} /></button></header>
      <div className="im-local-tabs" role="tablist" aria-label="助手来源" onKeyDown={event => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === "Home" ? "local" : event.key === "End" ? "discover" : tab === "local" ? "discover" : "local";
        setTab(next); document.getElementById(`im-local-tab-${next}`)?.focus();
      }}><button type="button" role="tab" id="im-local-tab-local" aria-controls="im-local-panel" aria-selected={tab === "local"} tabIndex={tab === "local" ? 0 : -1} data-testid="im-local-tab-local" onClick={() => setTab("local")}>本机已有<span>{choices.length}</span></button><button type="button" role="tab" id="im-local-tab-discover" aria-controls="im-local-panel" aria-selected={tab === "discover"} tabIndex={tab === "discover" ? 0 : -1} data-testid="im-local-tab-discover" onClick={() => setTab("discover")}>发现更多{management.catalog && <span>{management.catalog.entries.length}</span>}</button></div>
      <label className="im-local-search"><Search size={17} aria-hidden="true" /><input type="search" ref={searchInput} aria-label={tab === "local" ? "搜索本机助手" : "搜索更多助手"} placeholder={tab === "local" ? "搜索已安装的助手" : "搜索助手名称或用途"} value={search} onChange={event => setSearch(event.target.value)} onKeyDown={event => { if (event.key === "Enter") event.preventDefault(); }} data-testid="im-local-search" />{search && <button type="button" aria-label="清空助手搜索" data-testid="im-local-search-clear" onClick={() => { setSearch(""); searchInput.current?.focus(); }}><X size={15} /></button>}</label>
    </div>
    <div className="im-local-content" role="tabpanel" id="im-local-panel" aria-labelledby={`im-local-tab-${tab}`} data-testid="im-local-panel">
      {tab === "discover" ? <AssistantManagement management={management} localChoices={choices} query={search} blocked={blocked} onLocal={() => { setTab("local"); setSearch(""); }} onOpen={selectLocal} /> : <>
        <p className="im-local-intro">沿用这台 Mac 上已有的登录和模型配置，选择一位开始聊天。</p>
        {loading && <p role="status" className="im-local-loading"><Loader2 size={15} className="working" />{inventory ? "正在更新助手状态…" : "正在查找本机助手…"}</p>}
        {ready.length > 0 && <section className="im-local-choices"><h4 className="im-local-group-heading">可用</h4>{ready.map(renderChoice)}</section>}
        {setup.length > 0 && <section className="im-local-choices"><h4 className="im-local-group-heading">待配置</h4>{setup.map(renderChoice)}</section>}
        {!loading && inventory && (query ? !matching.length : !ready.length && !setup.length) && <div className="im-local-empty" data-testid="im-local-empty"><p>{query ? "没有找到匹配的本机助手。" : unsupported.length ? "已找到助手，当前版本尚不支持它们聊天。" : "还没有找到本机助手。"}</p>{query ? <button type="button" className="im-text-button" data-testid="im-local-reset-search" onClick={() => { setSearch(""); searchInput.current?.focus(); }}>查看全部本机助手</button> : <div><button type="button" className="im-primary" disabled={Boolean(busy)} data-testid="im-local-discover-empty" onClick={() => setTab("discover")}>发现更多助手<ChevronRight size={14} /></button><button type="button" className="im-text-button" disabled={Boolean(busy)} data-testid="im-local-connect-empty" onClick={onConnect}>连接其他助手</button></div>}</div>}
        {visibleUnsupported.length > 0 && <section className="im-local-choices"><h4 className="im-local-group-heading">暂不可用</h4>{visibleUnsupported.map(renderUnsupported)}</section>}
        {other.length > 0 && <details className="im-local-other"><summary data-testid="im-local-other">其他暂不可用的助手<span>{other.length}</span></summary>{other.map(renderUnsupported)}</details>}
        {loadError && <div className="im-local-load-error"><p className="im-error" role="alert">{loadError}</p><button type="button" className="im-text-button" data-testid="im-local-retry" disabled={loading || Boolean(busy)} onClick={() => void load(true)}>重新检查</button></div>}
        <AssistantCatalogStatus management={management} />
      </>}
    </div>
    <footer>
      {onCustomize && <div className="im-local-secondary"><button type="button" data-testid="im-local-customize" disabled={Boolean(busy)} onClick={() => onCustomize("agent")}><Bot size={16} />自定义角色</button><button type="button" data-testid="im-local-human" disabled={Boolean(busy)} onClick={() => onCustomize("human")}><UserRound size={16} />保存本地联系人</button>{onFriends && <button type="button" data-testid="im-local-add-friend" disabled={Boolean(busy)} onClick={onFriends}><UserPlus size={16} />加好友</button>}</div>}
      <button type="button" className="im-text-button" data-testid="im-local-connect" disabled={Boolean(busy)} onClick={onConnect}>连接远端助手与工具<ChevronRight size={14} /></button>
    </footer>
  </section>;
}
