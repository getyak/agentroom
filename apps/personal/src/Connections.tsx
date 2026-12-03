import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, Bot, Check, ChevronRight, FileText, Laptop, LibraryBig, Link2, Loader2, Plus, RefreshCw, Search, Terminal, Trash2, Unplug, X } from "lucide-react";
import grokIcon from "@agentstudio/brand/assets/grokbot.png";
import museIcon from "@agentstudio/brand/assets/muse-mark.png";
import chatgptIcon from "@agentstudio/brand/assets/chatgpt.png";
import cueIcon from "@agentstudio/brand/assets/cue.png";
import { api, key } from "./api";
import { desktopBridge } from "./native";
import { Avatar } from "./ContactAvatar";
import { localIntegrationGroup } from "./local-agent-choices.mjs";
import { DeviceSharing } from "./DeviceSharing";
import { RemoteNodes } from "./RemoteNodes";
import { MCPAccess } from "./MCPAccess";
import { NangoConnect, NangoSession } from "./NangoConnect";
import { CcSwitchInventory } from "./CcSwitchInventory";
import type { NativeIntegrationReply, NativeIntegrationRequest, PersonalServiceId } from "./desktop-contract";
import type { AgentPickerTab } from "./LocalAgentPicker";
import type { Bootstrap, Connection, Integrations, LocalAgent, Run } from "./types";

const PROVIDERS: { id: PersonalServiceId; name: string; description: string; icon: string }[] = [
  { id: "grokbot", name: "Grok Bot", description: "连接你已有的 Grok Bot", icon: grokIcon },
  { id: "muse", name: "Muse", description: "使用你的 Muse 助手", icon: museIcon },
  { id: "dots", name: "ChatGPT Dots", description: "连接 ChatGPT 中的个人 Agent", icon: chatgptIcon },
  { id: "cue", name: "Cue", description: "登录 Manus；为本工作间创建可撤销密钥，连接该账号的 Cue 助手", icon: cueIcon },
];
const platformLabel: Partial<Record<string, string>> = { darwin: "macOS", linux: "Linux", win32: "Windows" };
const FLOW_KEY = "agentstudio.personal.native-connection-flow";
const terminal = (state: string) => ["ready", "failed", "cancelled"].includes(state);
type Flow = { flowId: string; scope: "local" | "service"; title: string; progress: NativeIntegrationReply };
type AddressMode = Connection["type"] | "advanced";
const RUN_STATES: Record<Run["status"], string> = {
  queued: "已排队", running: "运行中", needs_input: "等待决定", blocked: "受阻", verifying: "核验中",
  completed: "已完成", failed: "失败", cancelled: "已停止", unknown: "状态待核对",
};
const runTime = new Intl.DateTimeFormat("zh-CN", { month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" });

function RunFact({ run }: { run?: Run }) {
  if (!run) return null;
  const at = run.finishedAt || run.startedAt || run.createdAt;
  const timestamp = Date.parse(at);
  return <small className="integration-run-fact" data-testid="personal-connection-run-fact">本对话最近运行 · {RUN_STATES[run.status]}{Number.isFinite(timestamp) && <> · <time dateTime={at}>{runTime.format(timestamp)}</time></>}</small>;
}

function jumpTo(source: HTMLElement, headingId: string) {
  const panel = source.closest<HTMLElement>(".preferences-content");
  const heading = panel?.querySelector<HTMLElement>(`#${headingId}`);
  if (!panel || !heading) return;
  const navHeight = panel.querySelector(".integration-jumps")?.getBoundingClientRect().height ?? 0;
  const offset = navHeight + parseFloat(getComputedStyle(panel).paddingTop) + 12;
  panel.scrollTop += heading.getBoundingClientRect().top - panel.getBoundingClientRect().top - offset;
  heading.focus({ preventScroll: true });
}
const message = (error: unknown) => error instanceof Error ? error.message : "暂时无法完成，请稍后重试。";
const webLink = (value?: string | null, { allowLoopback = false } = {}) => {
  try {
    const url = new URL(value || "");
    const loopback = allowLoopback && url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    return (url.protocol === "https:" || loopback) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
};
function restoreFlow(): Flow | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(FLOW_KEY) || "null");
    if (saved && typeof saved.flowId === "string" && saved.flowId.length <= 200 && ["local", "service"].includes(saved.scope))
      return { flowId: saved.flowId, scope: saved.scope, title: typeof saved.title === "string" ? saved.title.slice(0, 100) : "连接进度", progress: { state: "waiting", message: "正在核对之前的连接进度…" } };
  } catch { /* A stale session entry must not prevent opening preferences. */ }
  return null;
}
function rememberFlow(flow: Flow | null) {
  try {
    if (flow && !terminal(flow.progress.state)) sessionStorage.setItem(FLOW_KEY, JSON.stringify({ flowId: flow.flowId, scope: flow.scope, title: flow.title }));
    else sessionStorage.removeItem(FLOW_KEY);
  } catch { /* No credentials or input values are persisted here. */ }
}
function Row({ icon, name, description, action, children, testId }: {
  icon: ReactNode; name: string; description?: ReactNode; action?: ReactNode; children?: ReactNode; testId?: string;
}) {
  return <div className="integration-row" data-testid={testId}>
    <div className="integration-symbol" aria-hidden="true">{icon}</div>
    <div className="integration-copy"><strong>{name}</strong>{description && <p>{description}</p>}{children}</div>
    {action && <div className="integration-actions">{action}</div>}
  </div>;
}

export function Connections({ data, runs, onRefresh, onOpenAgentPicker }: {
  data: Bootstrap; runs?: readonly Run[]; onRefresh: () => Promise<void>; onOpenAgentPicker: (tab: AgentPickerTab) => void;
}) {
  const desktop = desktopBridge();
  const nativeAvailable = Boolean(desktop?.nativeIntegration);
  const [integrations, setIntegrations] = useState<Integrations | null>(null);
  const [catalog, setCatalog] = useState<NativeIntegrationReply | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [flowError, setFlowError] = useState("");
  const [notice, setNotice] = useState("");
  const [removalWarnings, setRemovalWarnings] = useState<{ id: string; name: string }[]>([]);
  const [flow, setFlow] = useState<Flow | null>(restoreFlow);
  const [inputValue, setInputValue] = useState("");
  const [ownOpen, setOwnOpen] = useState(false);
  const [ownUrl, setOwnUrl] = useState("");
  const [ownToken, setOwnToken] = useState("");
  const [manual, setManual] = useState<AddressMode | null>(null);
  const [name, setName] = useState("");
  const [type, setType] = useState<"a2a" | "mcp">("a2a");
  const [url, setUrl] = useState("");
  const [token, setToken] = useState("");
  const mounted = useRef(true), busyRef = useRef(false), loadVersion = useRef(0), flowRef = useRef(flow);
  flowRef.current = flow;
  const requestBodies = useRef(new Map<string, { signature: string; body: Record<string, unknown> }>());
  const loginInput = useRef<HTMLInputElement>(null);
  const manualTrigger = useRef<HTMLElement>(null);
  const lastAddressMode = useRef<AddressMode>(null);
  useEffect(() => {
    if (manual || busy) return;
    manualTrigger.current?.focus();
    manualTrigger.current = null;
  }, [manual, busy]);
  const native = useCallback((request: NativeIntegrationRequest) => {
    if (!desktop?.nativeIntegration) return Promise.reject(new Error("请在 AgentRoom Mac 应用中连接个人 Agent。"));
    return desktop.nativeIntegration(request);
  }, [desktop]);
  const nativeAction = async (request: NativeIntegrationRequest) => {
    const reply = await native(request);
    if (reply.state === "failed") throw new Error(reply.message || "暂时无法完成，请检查原服务后重试。");
    return reply;
  };
  const reload = useCallback(async (force = false) => {
    const version = ++loadVersion.current;
    const current = () => mounted.current && version === loadVersion.current;
    // Native service enumeration can wait on an unrelated provider. It must
    // not hold local discovery, server nodes or a completed enrollment hostage.
    if (nativeAvailable) void native({ kind: "services" }).then(value => {
      if (current()) setCatalog(value);
    }).catch(error => { if (current()) setError(message(error)); });
    try {
      const value = await api<Integrations>(force ? "/integrations/refresh" : "/integrations", force ? {} : undefined);
      if (current()) setIntegrations(value);
    } catch (error) { if (current()) setError(message(error)); }
    finally { if (current()) setLoading(false); }
  }, [native, nativeAvailable]);
  useEffect(() => {
    mounted.current = true; void reload();
    return () => { mounted.current = false; loadVersion.current++; };
  }, [reload]);
  useEffect(() => {
    if (!nativeAvailable) return;
    let stopped = false; let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (stopped) return;
      if (!busyRef.current) {
        const version = loadVersion.current;
        try {
          const latest = await native({ kind: "services" });
          if (!stopped && mounted.current && !busyRef.current && version === loadVersion.current) setCatalog(latest);
        } catch { /* Keep the last known catalog; explicit refresh reports failures. */ }
      }
      if (!stopped) timer = setTimeout(poll, 2000);
    };
    timer = setTimeout(poll, 2000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [native, nativeAvailable]);
  const refresh = useCallback(async (force = false) => { await onRefresh(); await reload(force); }, [onRefresh, reload]);
  const applyProgress = useCallback(async (reply: NativeIntegrationReply, context: Pick<Flow, "scope" | "title"> & { flowId?: string }) => {
    if (reply.state === "catalog") { if (mounted.current) setCatalog(reply); return; }
    const flowId = reply.flowId || context.flowId;
    if (!flowId) throw new Error(reply.message || "连接未返回可核对的进度，请重新检查。");
    const current = flowRef.current;
    if (context.flowId && current && current.flowId !== context.flowId) return;
    if (current?.flowId === flowId && terminal(current.progress.state) && !terminal(reply.state)) return;
    const next: Flow = { flowId, scope: context.scope, title: context.title, progress: reply };
    rememberFlow(next); flowRef.current = next;
    if (!mounted.current) return;
    setFlow(next); setFlowError("");
    if (reply.state === "ready") {
      setNotice(context.scope === "local" ? "登录配置已更新，可以在本机助手中选择使用。" : "个人 Agent 已连接。发送资料前仍会核对本次范围。");
      await refresh(context.scope === "local");
    }
  }, [refresh]);
  useEffect(() => {
    if (!flow || terminal(flow.progress.state) || !nativeAvailable) return;
    let stopped = false; let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (stopped) return;
      if (!busyRef.current) {
        try {
          const reply = await native({ kind: flow.scope === "local" ? "local-login-status" : "progress", flowId: flow.flowId });
          if (!stopped) await applyProgress(reply, flow);
        } catch (e) { if (!stopped) setFlowError(message(e)); }
      }
      if (!stopped) timer = setTimeout(poll, 1500);
    };
    void poll();
    return () => { stopped = true; clearTimeout(timer); };
  }, [flow?.flowId, flow?.scope, flow?.progress.state, nativeAvailable, native, applyProgress]);
  useEffect(() => { if (flow?.progress.state === "input") loginInput.current?.focus(); }, [flow?.flowId, flow?.progress.state]);
  const perform = async (id: string, work: () => Promise<unknown>, reloadAfter = true) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusy(id); setError(""); setNotice("");
    try { await work(); if (reloadAfter && mounted.current) await refresh(); }
    catch (e) { if (mounted.current) setError(message(e)); }
    finally { busyRef.current = false; if (mounted.current) setBusy(""); }
  };
  const removeConnection = async (connection: { id: string; name: string }) => {
    const receipt = await api<{ remoteRevocation?: string }>(`/connections/${encodeURIComponent(connection.id)}`, undefined, "DELETE");
    if (receipt.remoteRevocation === "unconfirmed") {
      setRemovalWarnings(previous => [...previous.filter(item => item.id !== connection.id), { id: connection.id, name: connection.name }]);
    }
  };
  const bodyFor = (id: string, input: Record<string, unknown>) => {
    const signature = JSON.stringify(input), previous = requestBodies.current.get(id);
    if (previous?.signature === signature) return previous.body;
    const body = { ...input, clientId: key() }; requestBodies.current.set(id, { signature, body }); return body;
  };
  const beginService = (id: PersonalServiceId, title: string) => perform(`service-${id}`, async () => {
    setInputValue(""); await applyProgress(await native({ kind: "connect", serviceId: id }), { scope: "service", title });
  }, false);
  const beginLogin = (agent: LocalAgent) => {
    if (agent.id !== "codex" && agent.id !== "claude") return;
    const agentId = agent.id;
    return perform(`login-${agentId}`, async () => {
      setInputValue(""); await applyProgress(await native({ kind: "local-login", agentId }), { scope: "local", title: `${agent.name} 登录` });
    }, false);
  };
  const closeAddress = () => { setToken(""); setError(""); setManual(null); };
  const toggleAddress = (mode: AddressMode, trigger: HTMLElement) => {
    if (busyRef.current) return;
    if (manual === mode) { closeAddress(); return; }
    if (lastAddressMode.current !== mode) { setName(""); setUrl(""); }
    lastAddressMode.current = mode;
    manualTrigger.current = trigger;
    setToken(""); setError(""); setManual(mode);
  };
  const addressType = manual === "advanced" ? type : manual;
  const detectAgent = manual === "a2a";
  const addressForm = addressType && <form id="personal-address-form" className="connection-form integration-address-form" onSubmit={event => {
    event.preventDefault();
    const request = `manual-${manual}`;
    void perform("manual", async () => {
      await api(detectAgent ? "/integrations/connect" : "/connections", bodyFor(request, {
        ...((!detectAgent || name.trim()) ? { name: name.trim() } : {}), ...(detectAgent ? { expectedType: "a2a" } : { type: addressType }), url, ...(token ? { token } : {}),
      }));
      requestBodies.current.delete(request);
      if (mounted.current) { setName(""); setUrl(""); closeAddress(); }
    });
  }}>
    <label>{detectAgent ? "名称（可选）" : "名称"}<input required={!detectAgent} autoFocus={!detectAgent} disabled={Boolean(busy)} value={name} onChange={event => setName(event.target.value)} placeholder={detectAgent ? "使用 Agent 提供的名称" : addressType === "a2a" ? "例如：研究助手" : "例如：资料查询"} data-testid="personal-connection-name" /></label>
    {manual === "advanced" && <label>连接方式<select disabled={Boolean(busy)} value={type} onChange={event => setType(event.target.value as Connection["type"])} data-testid="personal-connection-type"><option value="a2a">远端 Agent（A2A）</option><option value="mcp">工具服务（MCP）</option></select></label>}
    <label>{manual === "advanced" ? "服务地址" : addressType === "a2a" ? "A2A 地址" : "MCP 地址"}<input required autoFocus={detectAgent} type="url" disabled={Boolean(busy)} value={url} onChange={event => setUrl(event.target.value)} placeholder="https://…" data-testid="personal-connection-url" /></label>
    <details className="credential-details"><summary data-testid="personal-connection-auth-toggle">连接需要访问凭据？</summary><label>访问令牌（可选）<input type="password" autoComplete="new-password" spellCheck={false} maxLength={8000} disabled={Boolean(busy)} value={token} onChange={event => setToken(event.target.value)} data-testid="personal-connection-token" /></label><p className="field-help">本机仅用凭据向该地址认证。</p></details>
    {error && <p className="error-text" role="alert" data-testid="personal-integrations-error">{error}</p>}
    <div className="form-actions"><button className="text-button" type="button" data-testid="personal-connection-cancel" disabled={Boolean(busy)} onClick={closeAddress}>取消</button><button className="primary-button" disabled={Boolean(busy)} data-testid="personal-connection-save">{busy === "manual" ? "正在添加…" : manual === "advanced" ? "添加连接地址" : addressType === "a2a" ? "添加 Agent" : "添加 MCP 工具"}</button></div>
  </form>;
  const activeFlow = Boolean(flow && !terminal(flow.progress.state));
  const runtimePlatform = platformLabel[integrations?.hostPlatform ?? ""];
  const runnerSetupUrl = webLink(integrations?.runnerSetupUrl, { allowLoopback: true });
  const selected = integrations?.selectedLocalAgentId || data.settings.localAgentId || "codex";
  const inventoryRank = { configured: 0, setup: 1, install: 2, unsupported: 3 };
  const inventory = [...(integrations?.agents || [])].sort((a, b) =>
    inventoryRank[localIntegrationGroup(a)] - inventoryRank[localIntegrationGroup(b)] ||
    a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id));
  const visible = inventory.filter(agent => agent.id === selected || agent.installed && localIntegrationGroup(agent) !== "unsupported");
  const other = inventory.filter(agent => !visible.includes(agent));
  const localRow = (agent: LocalAgent) => <Row key={agent.id} testId={`personal-local-agent-${agent.id}`} icon={<Avatar contact={{ name: agent.name, color: "blue", kind: "agent", avatarAgent: agent.id }} size="small" />} name={agent.name}
    description={<>{({ configured: "登录已配置", setup: agent.auth.status === "required" ? "需要登录" : "登录状态待确认", install: "尚未安装", unsupported: "已安装 · 暂不支持聊天" })[localIntegrationGroup(agent)]}{agent.version && <span className="integration-version"> · {agent.version}</span>}</>}
    action={!agent.installed ? (webLink(agent.setupUrl) && <a className="integration-button" data-testid={`personal-local-install-${agent.id}`} href={webLink(agent.setupUrl)!} target="_blank" rel="noreferrer noopener">安装<ArrowUpRight size={13} /></a>)
      : !agent.execution.supported ? <span className="integration-state">暂未支持</span>
      : agent.auth.status === "configured" ? <button className={`integration-button${selected === agent.id ? " is-selected" : ""}`} data-testid={`personal-local-use-${agent.id}`} disabled={Boolean(busy) || selected === agent.id} onClick={() => void perform(`use-${agent.id}`, () => api(`/integrations/local/${agent.id}`, {}))}>{selected === agent.id ? <><Check size={14} />当前默认</> : busy === `use-${agent.id}` ? "正在切换…" : "设为默认"}</button>
      : agent.auth.status === "required" && nativeAvailable && ["codex", "claude"].includes(agent.id) ? <button className="integration-button" data-testid={`personal-local-login-${agent.id}`} disabled={Boolean(busy) || activeFlow} onClick={() => void beginLogin(agent)}>登录</button>
      : <button className="integration-button" disabled={Boolean(busy)} onClick={() => void perform("refresh", () => reload(true), false)}>检查登录</button>}>
    <RunFact run={runs?.findLast(run => run.mode === "codex" && (run.executionSnapshot?.agentId ?? run.localAgentId) === agent.id)} />
  </Row>;
  const nativeIds = new Set((catalog?.instances || []).map(item => item.connectionId).filter(Boolean));
  const presetIds = new Set((integrations?.presets || []).map(item => item.connectionId).filter(Boolean));
  const custom = data.connections.filter(item => !item.node && !nativeIds.has(item.id) && !presetIds.has(item.id));
  const connectionRunFact = (id: string) => <RunFact run={runs?.findLast(run => run.connectionId === id)} />;
  const customRows = (type: Connection["type"]) => custom.filter(item => item.type === type).map(connection => <Row key={connection.id} icon={<Unplug size={18} />} name={connection.name} description={connection.error || "已保存连接"} action={<button className="icon-button" data-testid={`personal-connection-remove-${connection.id}`} aria-label={`移除 ${connection.name}`} disabled={Boolean(busy)} onClick={() => void perform(`delete-${connection.id}`, () => removeConnection(connection))}><Trash2 size={16} /></button>}>
    {connectionRunFact(connection.id)}
    {connection.nango && <NangoSession connection={connection} onRenewed={() => refresh()} />}
    <details className="integration-details"><summary>连接详情</summary><dl><dt>服务地址</dt><dd>{connection.url}</dd><dt>连接方式</dt><dd>{connection.type.toUpperCase()}</dd>{connection.auth?.configured && <><dt>认证</dt><dd>本机已保存访问凭据；身份与权限由对方服务验证。</dd></>}</dl></details>
  </Row>);
  const current = flow?.progress;

  return <div className="connections" data-testid="personal-connections">
    <nav className="integration-jumps" aria-label="添加连接">
      <button type="button" data-testid="personal-jump-agents" onClick={event => jumpTo(event.currentTarget, "connections-add-agent-title")}><Bot size={16} aria-hidden="true" />添加 Agent</button>
      <button type="button" data-testid="personal-jump-tools" onClick={event => jumpTo(event.currentTarget, "connections-tools-title")}><Unplug size={16} aria-hidden="true" />添加工具</button>
    </nav>
    <section className="integration-section" aria-labelledby="connections-add-agent-title">
      <div className="integration-section-heading"><h3 id="connections-add-agent-title" tabIndex={-1} data-testid="personal-connections-heading-add-agent">Agent 来源</h3></div>
      <div className="integration-entry-options">
        <button type="button" data-testid="personal-add-agent-local" onClick={() => onOpenAgentPicker("local")}><Laptop size={17} aria-hidden="true" />本机已有<ChevronRight size={14} aria-hidden="true" /></button>
        <button type="button" data-testid="personal-add-agent-directory" onClick={() => onOpenAgentPicker("discover")}><LibraryBig size={17} aria-hidden="true" />从目录添加<ChevronRight size={14} aria-hidden="true" /></button>
        <button type="button" data-testid="personal-jump-servers" onClick={event => jumpTo(event.currentTarget, "connections-servers-title")}><Link2 size={17} aria-hidden="true" />地址或邀请<ChevronRight size={14} aria-hidden="true" /></button>
      </div>
      <button type="button" className="text-button integration-entry-link" data-testid="personal-jump-mac" onClick={event => jumpTo(event.currentTarget, "connections-mac-title")}>管理本机默认助手</button>
      <button type="button" className="text-button integration-entry-link" data-testid="personal-jump-services" onClick={event => jumpTo(event.currentTarget, "connections-agents-title")}>连接个人服务</button>
    </section>
    <section className="integration-section" aria-labelledby="connections-mac-title">
      <div className="integration-section-heading"><h3 id="connections-mac-title" tabIndex={-1} data-testid="personal-local-runtime-heading">本机助手</h3><button className="text-button" data-testid="personal-integrations-refresh" disabled={Boolean(busy)} onClick={() => void perform("refresh", () => reload(true), false)}><RefreshCw size={14} className={busy === "refresh" ? "working" : ""} />重新检查</button></div>
      <p className="integration-intro">默认助手用于之后发起的运行。{runtimePlatform && <> 运行设备系统为 <span data-testid="personal-local-runtime-platform">{runtimePlatform}</span>。</>}</p>
      {loading && <p className="integration-loading" role="status"><Loader2 size={15} className="working" />正在检查本机助手…</p>}
      {visible.map(localRow)}
      {other.length > 0 && <details className="integration-details" open={visible.length ? undefined : true}><summary>其他助手 · {other.length}</summary>{other.map(localRow)}</details>}
      <Row icon={<FileText size={19} />} name="本地资料整理" description="统计与保存原文，不调用模型" action={<span className="integration-state">始终可用</span>} />
      <p className="integration-note">检查运行此工作区的设备上的配置。运行结果可在聊天的执行记录里查看。</p>
      <CcSwitchInventory inventory={integrations?.ccSwitch} />
      {runnerSetupUrl && <a className="text-button integration-entry-link" href={runnerSetupUrl} target="_blank" rel="noreferrer"
        data-testid="personal-connect-runner">在网页连接另一台运行设备 <ArrowUpRight size={14} aria-hidden="true" /></a>}
    </section>

    <section className="integration-section" aria-labelledby="connections-agents-title">
      <div className="integration-section-heading"><h3 id="connections-agents-title" tabIndex={-1}>你的个人 Agent</h3></div>
      <p className="integration-intro">使用原有对话；不会导入历史。外发资料仍会先展示具体内容，再由你决定。</p>
      {!nativeAvailable && <p className="integration-note">在 AgentRoom Mac 应用中连接这些助手。</p>}
      {PROVIDERS.map(provider => {
        const instances = (catalog?.instances || []).filter(item => item.service === provider.id);
        const connected = instances.some(item => item.status === "ready" && item.connectionId);
        const InstanceGroup = instances.length > 2 ? "details" : "div";
        const needsAttention = instances.filter(item => item.status !== "ready" || !item.connectionId).length;
        return <div key={provider.id} className="integration-provider">
          <Row icon={<img src={provider.icon} alt="" />} name={provider.name} description={provider.description}
            action={<button className="integration-button" data-testid={`personal-service-connect-${provider.id}`} disabled={!nativeAvailable || Boolean(busy) || activeFlow || connected} onClick={() => void beginService(provider.id, provider.name)}>{connected ? <><Check size={14} />已连接</> : busy === `service-${provider.id}` ? "正在打开…" : instances.length ? "重新连接" : "连接"}</button>} />
          <InstanceGroup className={instances.length > 2 ? "integration-instances" : undefined} data-testid={`personal-service-instances-${provider.id}`}>
          {instances.length > 2 && <summary data-testid={`personal-service-instances-toggle-${provider.id}`}>{instances.length} 个助手 · 查看与管理{needsAttention > 0 && <small>{needsAttention} 个需要检查</small>}</summary>}
          {instances.map(instance => {
            const instanceId = instance.id || instance.instanceId;
            return <div key={instanceId || instance.name} className="integration-instance" data-testid="personal-service-instance"><Avatar contact={{ name: instance.name, kind: "agent", color: "teal", avatarService: instance.service, avatarDataUrl: instance.avatarDataUrl }} size="small" /><div><strong title={instance.name}>{instance.name}</strong><p>{instance.status === "ready" ? (instance.connectionId ? "已连接" : "登录已保存，尚未接入工作间") : instance.hasCredentials === false ? "登录记录未恢复，聊天与原消息已保留" : instance.status === "needs_login" ? "需要重新登录" : ["starting", "reconnecting"].includes(instance.status || "") ? "正在连接" : "需要检查"}{!instance.canOpen && " · 需要确认时请到原 App 处理"}</p>{instance.connectionId && connectionRunFact(instance.connectionId)}</div><div className="integration-actions">
              {instance.status === "ready" && !instance.connectionId && instanceId && <button className="integration-button" data-testid="personal-service-reconnect" disabled={Boolean(busy)} onClick={() => void perform(`reconnect-${instanceId}`, () => nativeAction({ kind: "reconnect", instanceId }))}>继续连接</button>}
              {instance.canOpen && instanceId && <button className="integration-button" disabled={Boolean(busy)} onClick={() => void perform(`open-${instanceId}`, () => nativeAction({ kind: "open", instanceId }), false)}>打开<ArrowUpRight size={13} /></button>}
              {instanceId && instance.hasCredentials !== false && <button className="icon-button" data-testid={`personal-service-remove-${instanceId}`} aria-label={`移除 ${instance.name}`} disabled={Boolean(busy)} onClick={() => void perform(`remove-${instanceId}`, () => nativeAction({ kind: "remove", instanceId }))}><Trash2 size={16} /></button>}
            </div></div>;
          })}
          </InstanceGroup>
        </div>;
      })}
      {(catalog?.instances || []).filter(instance => !instance.service).map(instance => <div className="integration-instance" data-testid="personal-service-missing" key={instance.id}>
        <div><strong>{instance.name}</strong><p>原登录记录未恢复。请在上方连接对应服务，聊天与原消息已保留。</p></div>
      </div>)}
      {flow && current && <div className={`integration-flow flow-${current.state}`} data-testid="personal-integration-flow" aria-label={flow.title}>
        <div className="integration-flow-heading"><strong>{flow.title}</strong>{terminal(current.state) && <button className="icon-button" aria-label="关闭连接进度" onClick={() => { rememberFlow(null); flowRef.current = null; setFlow(null); setInputValue(""); }}><X size={16} /></button>}</div>
        <p role="status" aria-live="polite">{current.message || (current.state === "ready" ? "连接已就绪。" : current.state === "cancelled" ? "已取消连接。" : current.state === "failed" ? "暂时没有完成连接，可以重新开始。" : "请在打开的登录页面完成操作；这里会继续核对进度。")}</p>
        {current.state === "waiting" && <div className="integration-flow-actions"><Loader2 className="working" size={15} /><span>等待本机确认</span></div>}
        {current.state === "waiting" && webLink(current.link?.url) && <details className="integration-details integration-login-link"><summary>改用常用浏览器登录</summary>
          <div className="integration-flow-input">
          <label>{current.link!.label}<input readOnly value={webLink(current.link?.url)!} aria-label="本次 Grok 登录链接" data-testid="personal-integration-login-url" onFocus={event => event.currentTarget.select()} /></label>
          <button className="integration-button" data-testid="personal-integration-copy-login" disabled={Boolean(busy)} onClick={() => void perform("copy-login", async () => { await applyProgress(await native({ kind: "choose", flowId: flow.flowId, choiceId: "copy-login" }), flow); setNotice("登录链接已复制。请在同一浏览器完成整轮验证，避免使用旧页面。"); }, false)}>复制登录链接</button>
          {current.expiresAt && <p className="field-help">本次将等待至 {new Date(current.expiresAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}。请从这个链接开始，并在同一浏览器完成登录。</p>}
          </div></details>}
        {(current.state === "choose" ? current.choices : current.state === "waiting" ? current.actions : [])?.map(choice => <button key={choice.id} className="integration-button" data-testid="personal-integration-choice" disabled={Boolean(busy)} onClick={() => void perform(`choose-${choice.id}`, async () => applyProgress(await native({ kind: "choose", flowId: flow.flowId, choiceId: choice.id }), flow), false)}>{choice.label}</button>)}
        {current.state === "input" && <form className="integration-flow-input" onSubmit={event => { event.preventDefault(); void perform("submit-login", async () => { await applyProgress(await native({ kind: "submit", flowId: flow.flowId, value: inputValue }), flow); if (mounted.current) setInputValue(""); }, false); }}><label>{current.label || "需要补充的信息"}<input ref={loginInput} data-testid="personal-integration-input" type={current.secret ? "password" : "text"} autoComplete={current.secret ? "new-password" : "off"} spellCheck={!current.secret} required maxLength={8000} disabled={Boolean(busy)} value={inputValue} onChange={event => setInputValue(event.target.value)} /></label>
          {current.link && webLink(current.link.url) && <a className="text-button" href={webLink(current.link.url)!} target="_blank" rel="noreferrer noopener">{current.link.label}<ArrowUpRight size={13} /></a>}
          {current.error && <p className="error-text" role="alert">{current.error}</p>}<button className="integration-button" data-testid="personal-integration-submit" disabled={Boolean(busy) || !inputValue.trim()}>继续</button></form>}
        {flowError && <p className="error-text" role="alert">{flowError} 进度已保留，会继续检查。</p>}
        {!terminal(current.state) && <button className="text-button" data-testid="personal-integration-cancel" disabled={Boolean(busy)} onClick={() => void perform("cancel-login", async () => { await applyProgress(await native({ kind: flow.scope === "local" ? "local-login-cancel" : "cancel", flowId: flow.flowId }), flow); setInputValue(""); }, false)}>取消这次连接</button>}
      </div>}
    </section>

    <section className="integration-section" aria-labelledby="connections-servers-title">
      <div className="integration-section-heading"><h3 id="connections-servers-title" tabIndex={-1} data-testid="personal-connections-heading-remote">地址或邀请</h3></div>
      <button type="button" className="text-button integration-own-toggle" data-testid="personal-add-a2a" aria-expanded={manual === "a2a"} disabled={Boolean(busy)} onClick={event => toggleAddress("a2a", event.currentTarget)}><Plus size={15} aria-hidden="true" />添加 A2A 地址</button>
      {manual === "a2a" && addressForm}
      <RemoteNodes nodes={integrations?.nodes || []} onRefresh={() => refresh()} runFact={connectionRunFact} />
      {customRows("a2a")}
    </section>

    <section className="integration-section" aria-labelledby="connections-tools-title">
      <div className="integration-section-heading"><h3 id="connections-tools-title" tabIndex={-1} data-testid="personal-connections-heading-tools">工具连接</h3></div>
      <p className="integration-intro">连接工具后，选择可使用它的 Agent、私聊或群聊。</p>
      <button type="button" className="text-button integration-own-toggle" data-testid="personal-add-mcp" aria-expanded={manual === "mcp"} disabled={Boolean(busy)} onClick={event => toggleAddress("mcp", event.currentTarget)}><Plus size={15} aria-hidden="true" />添加 MCP 地址</button>
      {manual === "mcp" && addressForm}
      <NangoConnect onConnected={() => refresh()} refreshToken={data.connections} />
      {(integrations?.presets || []).map(preset => <Row key={preset.id} icon={<Search size={19} />} name={preset.name} description={<>{preset.description}<span className="integration-account">{preset.account}</span></>}
        action={<><button className="integration-button" data-testid={`personal-preset-connect-${preset.id}`} disabled={Boolean(busy) || Boolean(preset.connectionId)} onClick={() => void perform(`preset-${preset.id}`, async () => { await api("/integrations/connect", bodyFor(`preset-${preset.id}`, { presetId: preset.id })); requestBodies.current.delete(`preset-${preset.id}`); })}>{preset.connectionId ? <><Check size={14} />已连接</> : busy === `preset-${preset.id}` ? "正在核对…" : "连接"}</button>{preset.connectionId && <button className="icon-button" aria-label={`断开 ${preset.name}`} disabled={Boolean(busy)} onClick={() => void perform(`disconnect-${preset.id}`, () => removeConnection({ id: preset.connectionId!, name: preset.name }))}><Unplug size={15} /></button>}</>}>
        {preset.connectionId && connectionRunFact(preset.connectionId)}
      </Row>)}
      {customRows("mcp")}
      {removalWarnings.map(connection => <p className="nango-receipt-warning" role="status" key={connection.id} data-testid={`personal-nango-removal-receipt-${connection.id}`}>
        {connection.name} 已从本机移除。Nango 远端会话撤销尚未确认，可能保持有效至原会话过期；请到 Nango 核对。
      </p>)}
    </section>

    <MCPAccess refreshToken={data.connections} />

    <DeviceSharing onRefresh={() => refresh()} />
    <section className="integration-section" aria-labelledby="connections-address-title">
      <div className="integration-section-heading"><h3 id="connections-address-title">其他连接方式</h3></div>
      <button type="button" className="text-button integration-own-toggle" data-testid="personal-own-service" aria-expanded={ownOpen} onClick={() => { setOwnOpen(!ownOpen); setOwnToken(""); }}><Plus size={15} aria-hidden="true" />从地址自动识别 Agent 或工具</button>
      {ownOpen && <form className="integration-url-form" onSubmit={event => { event.preventDefault(); void perform("own-service", async () => { await api("/integrations/connect", bodyFor("own-service", { url: ownUrl, ...(ownToken ? { token: ownToken } : {}) })); requestBodies.current.delete("own-service"); if (mounted.current) { setOwnUrl(""); setOwnToken(""); setOwnOpen(false); } }); }}>
        <label>服务地址<input type="url" required placeholder="粘贴服务提供的连接地址" data-testid="personal-own-service-url" disabled={Boolean(busy)} value={ownUrl} onChange={event => setOwnUrl(event.target.value)} /></label>
        <details className="credential-details"><summary>需要访问凭据？</summary><label>访问令牌（可选）<input type="password" autoComplete="new-password" spellCheck={false} maxLength={8000} disabled={Boolean(busy)} value={ownToken} onChange={event => setOwnToken(event.target.value)} data-testid="personal-own-service-token" /></label><p className="field-help">凭据只用于这个连接，不交给模型。</p></details>
        <div className="form-actions"><button className="text-button" type="button" disabled={Boolean(busy)} onClick={() => { setOwnToken(""); setOwnOpen(false); }}>取消</button><button className="integration-button" disabled={Boolean(busy)} data-testid="personal-own-service-save">{busy === "own-service" ? "正在识别…" : "连接"}</button></div>
      </form>}
      <details className="integration-advanced" open={manual === "advanced"}>
        <summary data-testid="personal-add-connection" onClick={event => { event.preventDefault(); toggleAddress("advanced", event.currentTarget); }}>高级连接</summary>
        {manual === "advanced" && addressForm}
      </details>
    </section>
    {notice && <p className="integration-notice" role="status">{notice}</p>}
    {error && !manual && <p className="error-text" role="alert" data-testid="personal-integrations-error">{error}</p>}
  </div>;
}
