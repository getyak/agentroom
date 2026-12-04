import { useEffect, useRef, useState, type RefObject } from "react";
import { ArrowUpRight, ChevronRight, Link, Plus, Search, X } from "lucide-react";
import { api, key, RequestError } from "./api";
import { Avatar } from "./ContactAvatar";
import { canStartContactChat } from "./contact-directory.mjs";
import { containsConnectionSecret, directoryMatches, parseDiscoveryInput, type DirectoryAgent } from "./quick-discovery";
import type { Connection, Contact, ThreadSummary } from "./types";
import "./discovery.css";

type LinkTarget = { kind: "url"; url: string; token?: string; entry?: DirectoryAgent };
type DeviceTarget = { kind: "device"; url: string; token: string };
type Target = LinkTarget | DeviceTarget;
type ServicePreview = {
  type: "a2a" | "mcp"; name: string; url: string; skills?: { name: string; description?: string }[];
  description?: string;
  routing?: { protocolBinding: string; protocolVersion: string; tenant?: string };
  requiresAuth?: boolean; paymentDeclared?: boolean; connectionId?: string; previewKey: string;
};
type DevicePreview = { id: string; name: string; agents: { id: string; name: string; availability: string }[] };
type Preview = { kind: "url"; item: ServicePreview } | { kind: "device"; item: DevicePreview };
type ActionCurrent = () => boolean;
type Props = {
  contacts: Contact[];
  threads: ThreadSummary[];
  query: string;
  onQuery: (value: string) => void;
  inputRef: RefObject<HTMLInputElement | null>;
  onOpenContact: (person: Contact, current: ActionCurrent) => Promise<void>;
  onOpenConnection: (id: string, current: ActionCurrent) => Promise<void>;
  onRefresh: () => Promise<void>;
  onSetupLocal: () => void;
  onConnectionSettings: () => void;
};

const plainError = (error: unknown) => error instanceof Error ? error.message : "暂时无法继续，请重试。";
const errorCode = (error: unknown) => error instanceof RequestError ? error.code : "";
const authError = (code: string) => code === "integration_auth_required" || code === "integration_auth_rejected";
const stalePreview = (code: string) => code === "integration_preview_changed" || code === "node_preview_changed";
const localStatus = (person: Contact) => person.availability === "login_required" ? "需要登录" :
  person.availability === "not_installed" ? "尚未安装" : person.presence?.state === "offline" ? "设备离线" : "待配置";

export function Discovery({ contacts, threads, query, onQuery, inputRef, onOpenContact, onOpenConnection, onRefresh, onSetupLocal, onConnectionSettings }: Props) {
  const [target, setTarget] = useState<Target | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [busy, setBusy] = useState("");
  const [failure, setFailure] = useState({ code: "", message: "" });
  const [notice, setNotice] = useState("");
  const [token, setToken] = useState("");
  const [invitationInput, setInvitationInput] = useState<string | null>(null);
  const [saved, setSaved] = useState<Connection[]>([]);
  const [linkMode, setLinkMode] = useState(false);
  const epoch = useRef(0);
  const saving = useRef(false);
  const confirmation = useRef<{ signature: string; clientId: string } | null>(null);
  const confirmedService = useRef<ServicePreview | null>(null);
  const reviewedDevice = useRef<string | null>(null);

  useEffect(() => () => { epoch.current++; }, []);

  const inspect = async (next: Target, prior?: { nodeId: string; selected: string[] }) => {
    if (saving.current) return;
    const current = ++epoch.current;
    setTarget(next); setPreview(null); setFailure({ code: "", message: "" }); setNotice(""); setSaved([]);
    confirmedService.current = null;
    confirmation.current = null;
    if (!prior) { reviewedDevice.current = null; setSelectedAgents([]); }
    setBusy("preview");
    try {
      const body = { url: next.url, ...(next.token ? { token: next.token } : {}) };
      if (next.kind === "device") {
        const item = await api<DevicePreview>("/nodes/preview", body);
        if (current !== epoch.current) return;
        const available = item.agents.map(agent => agent.id);
        setSelectedAgents(prior ? (prior.nodeId === item.id ? prior.selected.filter(id => available.includes(id)) : []) : available.length === 1 ? available : []);
        reviewedDevice.current = item.id;
        setPreview({ kind: "device", item });
      } else {
        const item = await api<ServicePreview>("/integrations/preview", body);
        if (current !== epoch.current) return;
        setPreview({ kind: "url", item });
      }
    } catch (error) {
      if (current === epoch.current) setFailure({ code: errorCode(error), message: plainError(error) });
    } finally {
      if (current === epoch.current) setBusy("");
    }
  };

  const close = (focus = true) => {
    if (saving.current) return;
    epoch.current++;
    setBusy(""); setTarget(null); setPreview(null); setFailure({ code: "", message: "" }); setToken(""); setInvitationInput(null);
    setNotice(""); setSaved([]); setLinkMode(false); setSelectedAgents([]);
    confirmation.current = null; confirmedService.current = null; reviewedDevice.current = null;
    if (focus) inputRef.current?.focus();
  };

  const recognize = (value: string) => {
    const parsed = parseDiscoveryInput(value);
    if (parsed.kind === "search") return false;
    if (parsed.kind === "invalid") {
      close(false);
      setFailure({ code: "invalid_input", message: "请粘贴完整的设备邀请，或使用不含凭据和查询参数的服务地址。" });
      return true;
    }
    setToken(""); setInvitationInput(null);
    void inspect(parsed);
    return true;
  };
  const changeQuery = (value: string) => {
    if (invitationInput !== null || value.trimStart().startsWith("{")) {
      if (invitationInput === null) close(false);
      setInvitationInput(value || null);
      setFailure({ code: "", message: "" });
      return;
    }
    if (containsConnectionSecret(value) && recognize(value)) return;
    if (showPreview) close(false);
    onQuery(value);
  };
  const submitInput = () => {
    if (invitationInput === null) {
      recognize(query);
      return;
    }
    const parsed = parseDiscoveryInput(invitationInput);
    if (parsed.kind !== "device") {
      setFailure({ code: "invalid_invitation", message: "请输入或粘贴从来源设备复制的完整邀请。" });
      return;
    }
    setInvitationInput(null);
    void inspect(parsed);
  };

  const action = async (id: string, work: (current: ActionCurrent) => Promise<void>) => {
    if (saving.current || busy === "preview") return;
    const current = epoch.current;
    saving.current = true;
    setBusy(id); setFailure({ code: "", message: "" });
    try { await work(() => current === epoch.current); }
    catch (error) {
      if (current === epoch.current) setFailure({ code: errorCode(error), message: plainError(error) });
    } finally {
      saving.current = false;
      if (current === epoch.current) setBusy("");
    }
  };

  const confirm = () => void action("confirm", async current => {
    if (!preview || !target || preview.kind !== target.kind) return;
    if (preview.kind === "url" && target.kind === "url") {
      const item = confirmedService.current || preview.item;
      if (item.connectionId) {
        if (item.type === "a2a") await onOpenConnection(item.connectionId, current);
        else {
          setNotice("这个工具已连接。可在聊天的工具入口选择使用。");
          setSaved([]);
        }
        return;
      }
      if (item.requiresAuth && !target.token) return;
      const body = { url: target.url, previewKey: item.previewKey, ...(target.token ? { token: target.token } : {}) };
      if (confirmation.current?.signature !== item.previewKey) confirmation.current = { signature: item.previewKey, clientId: key() };
      const connection = await api<Connection>("/integrations/connect", { ...body, clientId: confirmation.current.clientId });
      if (!current()) return;
      confirmedService.current = { ...item, connectionId: connection.id };
      setTarget({ kind: "url", url: target.url, entry: target.entry });
      if (connection.type === "a2a") {
        setPreview({ kind: "url", item: confirmedService.current });
        await onOpenConnection(connection.id, current);
      } else {
        setPreview({ kind: "url", item: confirmedService.current });
        await onRefresh();
        if (current()) setNotice("工具已连接。可在聊天的工具入口选择使用。");
      }
      return;
    }
    if (preview.kind !== "device" || target.kind !== "device" || !selectedAgents.length) return;
    const signature = JSON.stringify([preview.item.id, selectedAgents]);
    if (confirmation.current?.signature !== signature) confirmation.current = { signature, clientId: key() };
    const result = await api<{ connections: Connection[] }>("/nodes/connect", {
      url: target.url, token: target.token, expectedNodeId: preview.item.id,
      expectedAgentIds: preview.item.agents.map(agent => agent.id),
      selectedAgentIds: selectedAgents, clientId: confirmation.current.clientId,
    });
    if (!current()) return;
    const connections = result.connections.filter(item => item.node && selectedAgents.includes(item.node.agentId));
    setSaved(connections); setTarget(null); setToken(""); setPreview(null);
    await onRefresh();
    if (!current()) return;
    const [only] = connections;
    if (only && connections.length === 1 && preview.item.agents.find(agent => agent.id === only.node?.agentId)?.availability === "configured") {
      await onOpenConnection(only.id, current);
    } else setNotice(connections.length ? `已添加 ${connections.length} 位设备 Agent。` : "设备已连接，正在更新联系人。");
  });

  const search = query.trim().toLocaleLowerCase();
  const recent = new Map(threads.filter(thread => thread.kind === "direct").flatMap(thread =>
    (thread.memberIds || []).filter(id => id !== "self").map(id => [id, thread.updatedAt] as const)));
  const agents = contacts.filter(person => person.kind === "agent" && !person.systemRole &&
    (person.connectionType !== "mcp" || !!person.chatBackend) && !!person.binding);
  const eligible = agents.filter(person => !search || [person.name, person.description, person.handle, person.providerName,
    person.presence?.deviceName, ...(person.a2aCard?.skills.map(skill => skill.name) || [])]
    .some(value => value?.toLocaleLowerCase().includes(search)));
  const isReady = (person: Contact) => person.availability === "ready" && !person.configurationError && person.presence?.state !== "offline";
  const ready = eligible.filter(isReady).sort((a, b) =>
    (recent.get(b.id) || "").localeCompare(recent.get(a.id) || "") || a.name.localeCompare(b.name, "zh-CN"));
  const needsSetup = eligible.filter(person => !isReady(person) && (search || person.added || person.availability !== "not_installed"));
  const matches = directoryMatches(query);
  const cards = search ? matches : matches.slice(0, 2);
  const showPreview = target || preview || notice || failure.message || linkMode;
  const previewName = preview?.item.name ?? (target ? new URL(target.url).host : "");
  const payment = preview?.kind === "url" && (preview.item.paymentDeclared || (target?.kind === "url" && target.entry?.payment));
  const needsToken = target?.kind === "url" && (authError(failure.code) || (!target.token && preview?.kind === "url" && preview.item.requiresAuth && !preview.item.connectionId));
  const confirmLabel = preview?.kind === "device" ? (selectedAgents.length === 1 && preview.item.agents.length === 1 ? "连接设备 Agent" : `添加选中的 Agent`) :
    preview?.item.type === "mcp" ? (preview.item.connectionId ? "已连接" : "保存工具") :
    preview?.item.connectionId ? "打开聊天" : "连接并打开聊天";

  const row = (person: Contact) => {
    const canOpen = isReady(person) || (recent.has(person.id) && canStartContactChat(person));
    const local = person.binding?.type === "local";
    const location = local ? "本机" : person.presence?.deviceName || person.providerName || "已连接服务";
    const text = canOpen ? (local && person.added === false ? "添加并聊天" : "打开聊天") : local ? "查看配置" : "连接设置";
    return <div className="discovery-row" key={person.id}>
      <Avatar contact={person} />
      <span className="discovery-row-text"><strong>{person.name}</strong><small>{location}{isReady(person) ? "" : ` · ${localStatus(person)}`}</small></span>
      <button type="button" data-testid={`discovery-open-${local ? "local" : "connection"}-${person.id}`}
        className={canOpen && local && person.added === false ? "im-primary" : "im-secondary"} disabled={Boolean(busy)}
        onClick={() => canOpen ? void action(person.id, current => onOpenContact(person, current)) : local ? onSetupLocal() : onConnectionSettings()}>{text}</button>
    </div>;
  };

  return <div className="discovery-page" data-testid="discovery-page">
    <div className="discovery-content">
      <header className="discovery-heading"><h1>发现</h1><button type="button" className="im-secondary" data-testid="discovery-add" disabled={saving.current}
        onClick={() => { setLinkMode(true); inputRef.current?.focus(); }}><Plus size={15} />连接</button></header>
      <form onSubmit={event => { event.preventDefault(); submitInput(); }}>
        <label className="discovery-search"><Search size={18} aria-hidden="true" />
          <input type={invitationInput === null ? "search" : "password"} ref={inputRef} value={invitationInput ?? query} data-testid="discovery-search"
            aria-label={invitationInput === null ? "搜索 Agent、技能或粘贴链接" : "输入设备邀请"}
            placeholder={linkMode ? "粘贴服务地址或设备邀请" : "搜 Agent 或能力，也可以粘贴链接"}
            disabled={saving.current} maxLength={2048} autoComplete="off" spellCheck={false}
            onChange={event => changeQuery(event.currentTarget.value)}
            onPaste={event => {
              const pasted = event.clipboardData.getData("text/plain");
              if (recognize(pasted)) event.preventDefault();
            }}
            onDrop={event => {
              const dropped = event.dataTransfer.getData("text/plain");
              if (recognize(dropped)) event.preventDefault();
            }}
            onKeyDown={event => {
              if (event.key === "Escape" && (showPreview || invitationInput !== null) && !event.nativeEvent.isComposing) {
                event.preventDefault(); close();
              }
            }} />
        </label>
      </form>

      {showPreview && <section className="discovery-preview" aria-label="连接预览" aria-busy={busy === "preview"} data-testid="discovery-preview">
        <div className="discovery-preview-heading">
          <div><h2>{previewName || (notice ? "连接结果" : "连接预览")}</h2>
            {preview?.kind === "url" ? <small>{preview.item.url}</small> :
              target && previewName !== new URL(target.url).host && <small>{new URL(target.url).host}</small>}</div>
          <button type="button" className="im-icon" disabled={saving.current} aria-label="关闭预览" data-testid="discovery-preview-close"
            onClick={() => close()}><X size={17} /></button>
        </div>
        {busy === "preview" && <p role="status">正在读取连接信息…</p>}
        {linkMode && !target && !notice && <p>粘贴 Agent、工具服务的域名或地址，也可粘贴从来源设备复制的邀请。</p>}
        {preview?.kind === "url" && <>
          <div className="discovery-tags"><span>{preview.item.type === "a2a" ? "远端 Agent" : "工具服务"}</span>
            {preview.item.connectionId && <span>已连接</span>}{payment && <span className="discovery-caution">含支付说明</span>}</div>
          {preview.item.description && <p>{preview.item.description}</p>}
          {preview.item.routing?.tenant && <small>服务租户 · {preview.item.routing.tenant}</small>}
          {preview.item.type === "a2a" && <p>{payment ? "试用前请向服务方核对本次价格与输出。" : "名片已识别，实际任务交付待验证。"}</p>}
          {!!preview.item.skills?.length && <details className="discovery-more"><summary>{preview.item.type === "a2a" ? "查看声明的技能" : "查看可用工具"} · {preview.item.skills.length}</summary>
            <ul>{preview.item.skills.map((skill, index) => <li key={`${skill.name}-${index}`}>{skill.name}</li>)}</ul></details>}
          {preview.item.routing && <details className="discovery-more"><summary>协议详情</summary><small>A2A {preview.item.routing.protocolVersion} · {preview.item.routing.protocolBinding}</small></details>}
        </>}
        {preview?.kind === "device" && <fieldset className="discovery-device-list" disabled={Boolean(busy)}>
          <legend>来源设备共享的 Agent</legend>
          {preview.item.agents.map(agent => <label key={agent.id}><input type="checkbox" checked={selectedAgents.includes(agent.id)}
            onChange={() => setSelectedAgents(current => current.includes(agent.id) ? current.filter(id => id !== agent.id) : [...current, agent.id])}
            data-testid={`discovery-device-agent-${agent.id}`} />{agent.name}{agent.availability !== "configured" && <small>状态待核对</small>}</label>)}
        </fieldset>}
        {needsToken && target?.kind === "url" && <form className="discovery-auth" onSubmit={event => {
          event.preventDefault();
          if (token.trim()) { const value = token.trim(); setToken(""); void inspect({ ...target, token: value }); }
        }}>
          <label>访问令牌<input type="password" required autoComplete="new-password" value={token} disabled={Boolean(busy)} maxLength={8000} onChange={event => setToken(event.currentTarget.value)} /></label>
          <button type="submit" className="im-secondary" disabled={Boolean(busy)}>继续预览</button>
        </form>}
        {failure.message && <p className="error-text" data-testid="discovery-error" role="alert">{failure.message}</p>}
        {notice && <p role="status" data-testid="discovery-notice">{notice}</p>}
        <div className="discovery-actions">
          {preview && !needsToken && !stalePreview(failure.code) && <button type="button" className="im-primary"
            data-testid="discovery-preview-confirm" disabled={Boolean(busy) || (preview.kind === "device" ? !selectedAgents.length : preview.item.type === "mcp" && !!preview.item.connectionId)}
            onClick={confirm}>{busy === "confirm" ? "正在连接…" : confirmLabel}</button>}
          {failure.message && target && (!preview || stalePreview(failure.code)) && !needsToken &&
            <button type="button" className="im-secondary" data-testid="discovery-preview-retry" disabled={Boolean(busy)}
              onClick={() => void inspect(target, target.kind === "device" && reviewedDevice.current
                ? { nodeId: reviewedDevice.current, selected: selectedAgents } : undefined)}>重新读取</button>}
          {target?.kind === "url" && target.entry && <a href={target.entry.url} target="_blank" rel="noreferrer">原始名片 <ArrowUpRight size={13} /></a>}
          {failure.message && <button type="button" className="text-button" onClick={onConnectionSettings}>连接设置</button>}
          {saved.map(connection => <button key={connection.id} type="button" className="im-secondary" disabled={Boolean(busy)}
            onClick={() => void action(connection.id, current => onOpenConnection(connection.id, current))}>打开 {connection.name}</button>)}
        </div>
      </section>}

      {(!target || search) && <>
        <section className="discovery-section" aria-label="可用 Agent">
          {ready.length > 0 && <><h2>{search ? "已可用的匹配项" : "立即可用"}</h2><div className="discovery-list">{ready.slice(0, search ? 30 : 5).map(row)}</div></>}
          {!ready.length && !search && <div className="discovery-empty"><p>配置好本机助手后，就可以在这里直接打开聊天。</p>
            <button type="button" className="im-secondary" onClick={onSetupLocal}>检查本机助手</button></div>}
          {!!needsSetup.length && <details className="discovery-more"><summary>待配置或暂不可用 · {needsSetup.length}</summary>
            <div className="discovery-list">{needsSetup.slice(0, 15).map(row)}</div></details>}
        </section>
        <section className="discovery-section" aria-label="公开 Agent">
          <div className="discovery-section-heading"><h2>公开 Agent</h2><a href="https://boternity.com/a2a-index" target="_blank" rel="noreferrer">公开目录 <ArrowUpRight size={13} /></a></div>
          {!search && <div className="discovery-actions discovery-shortcuts">
            {["图像生成", "网页研究", "航班"].map(label => <button key={label} type="button" className="im-secondary" onClick={() => onQuery(label)}>{label}</button>)}
          </div>}
          <div className="discovery-cards">{cards.map(({ entry, skills }) => <button type="button" key={entry.id} data-testid={`discovery-result-${entry.id}`}
            className="discovery-card" disabled={saving.current} aria-pressed={target?.kind === "url" && target.url === entry.url}
            onClick={() => { setToken(""); void inspect({ kind: "url", url: entry.url, entry }); }}>
            <div className="discovery-card-name"><span className="discovery-monogram" aria-hidden="true">{entry.name[0]}</span>
              <span><strong>{entry.name}</strong><small>{new URL(entry.url).hostname}</small></span></div>
            <div className="discovery-tags">{skills.map(skill => <span key={skill}>{skill}</span>)}</div>
            <span className="discovery-card-foot">{entry.payment ? "有支付说明" : "查看名片"}<ChevronRight size={15} /></span>
          </button>)}</div>
          {search && !cards.length && <p className="discovery-muted">公开样例中没有匹配项。可继续粘贴名片地址。</p>}
        </section>
      </>}
      <details className="discovery-more discovery-methods"><summary>更多接入方式</summary>
        <div className="discovery-actions">
          <button type="button" className="im-secondary" onClick={onSetupLocal}>本机助手</button>
          <button type="button" className="im-secondary" onClick={() => { setLinkMode(true); inputRef.current?.focus(); }}><Link size={14} />粘贴设备邀请</button>
          <button type="button" className="im-secondary" onClick={onConnectionSettings}>设备、工具与服务设置</button>
        </div>
      </details>
    </div>
  </div>;
}
