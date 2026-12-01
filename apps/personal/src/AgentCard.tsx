import type { Contact } from "./types";
import { useEffect, useRef, useState } from "react";
import { Activity, BrainCircuit, ChevronRight, CircleHelp, Clock3, Cpu, Globe, Laptop, Link2, LockKeyhole, MessageCircle, MessagesSquare, Monitor, OctagonPause, RefreshCw, TriangleAlert, Wallet } from "lucide-react";
import { api } from "./api";
import { AgentUsageDetails } from "./AgentUsageHistory";
import "./profile-cards.css";
import "./agent-card.css";

const date = (value: string) => new Date(value).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const quotaReasons: Record<string, string> = { not_supported: "当前接入尚不支持读取额度", not_provided: "服务尚未提供额度数据", read_failed: "额度读取失败，稍后重试", login_required: "登录后可检查额度", provider_managed: "额度由模型提供商管理，尚未提供查询数据" };
const windowLabel = (minutes: number | null, index: number) => minutes ? minutes % 1440 === 0 ? `${minutes / 1440} 天` : minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟` : `用量窗口 ${index + 1}`;

/** Dated adapter facts, presented as a compact calling card. */
export function AgentCard({ contact }: { contact: Contact }) {
  const [fresh, setFresh] = useState<Contact | null>(null), [reading, setReading] = useState(false), [error, setError] = useState("");
  const sequence = useRef(0);
  const signature = JSON.stringify([contact.id, contact.version, contact.binding, contact.chatBackend, contact.configuration, contact.configurationError, contact.presence?.state, contact.presence?.deviceAccess, contact.agentInfo, contact.a2aCard, contact.localCodexAccount]);
  const currentSignature = useRef(signature); currentSignature.current = signature;
  useEffect(() => { sequence.current++; setFresh(null); setReading(false); setError(""); return () => { sequence.current++; }; }, [signature]);
  const binding = contact.connectionType === "mcp" ? contact.chatBackend : contact.binding;
  const local = binding?.type === "local";
  const backend = binding?.type === "local" ? binding.localAgentId : null;
  const supported = backend !== null && ["codex", "claude", "pi"].includes(backend);
  const configuration = contact.execution;
  const info = fresh?.agentInfo || contact.agentInfo, quota = info?.quota;
  const profile = (fresh || contact).a2aCard;
  const stale = Boolean(info?.checkedAt && Date.now() - Date.parse(info.checkedAt) > 120_000) || ["offline", "reconnecting", "attention"].includes((fresh || contact).presence?.state || "");
  const model = info?.model || configuration?.model;
  const provider = info?.provider || configuration?.provider;
  const thinking = info?.thinking || configuration?.thinking;
  const account = (fresh || contact).localCodexAccount;
  const planLabel: Record<string, string> = { free: "Free", go: "Go", plus: "Plus", pro: "Pro", team: "Team", business: "Business", enterprise: "Enterprise", edu: "Edu" };
  const plan = account?.plan && planLabel[account.plan];
  const location = (fresh || contact).presence?.deviceName || (local ? "这台 Mac" : binding ? "服务接入" : "接入待配置");
  const LocationIcon = local ? Laptop : (fresh || contact).presence?.deviceName ? Monitor : Globe;
  const deviceAccess = (fresh || contact).presence?.deviceAccess;
  const deviceCapability = deviceAccess && { tools: "可聊天和使用工具", chat: "仅聊天", source: "需在来源设备或受信任的设备使用" }[deviceAccess];
  const refresh = async () => {
    if (reading) return;
    const current = ++sequence.current, accepted = signature; setReading(true); setError("");
    const active = () => current === sequence.current && accepted === currentSignature.current;
    try { const result = await api<Contact>(`/contacts/${contact.id}/info`, {}); if (active()) setFresh(result); }
    catch (error) { if (active()) setError(error instanceof Error ? error.message : "暂时无法读取，保留上次信息。"); }
    finally { if (active()) setReading(false); }
  };
  const capabilities = [
    ...(supported || contact.connectionType === "a2a" ? [{ Icon: MessageCircle, label: "文字对话" }] : []),
    ...(supported ? [{ Icon: MessagesSquare, label: "独立会话" }, { Icon: OctagonPause, label: "停止本机执行" }] : []),
    ...(backend === "codex" || backend === "pi" ? [{ Icon: Activity, label: "正文进度" }] : []),
  ];
  return <section className="im-agent-card" data-testid="im-agent-card" aria-label={`${contact.name}的名片`}>
    <div className="im-agent-card-heading">
      <h3>模型与额度</h3>
      {reading && <span className="im-agent-card-refresh-status" role="status">正在读取…</span>}
      <button type="button" className="im-agent-card-refresh" title={reading ? "正在读取" : "重新读取"} aria-label={reading ? "正在读取" : "重新读取"}
        data-testid="im-agent-card-refresh" onClick={() => void refresh()} disabled={reading}><RefreshCw size={14} aria-hidden="true" className={reading ? "working" : ""} /></button>
    </div>
    <div className="im-agent-card-facts" aria-busy={reading}>
      <div className="im-agent-card-configuration">
        <div className="im-agent-card-model"><span className="im-agent-card-label"><Cpu size={14} aria-hidden="true" />模型</span><strong data-testid="im-agent-card-model" className={!model ? "im-agent-card-unknown" : undefined}>{model || (local ? "尚未确认，请完善配置" : "服务尚未提供模型信息")}</strong>
          {(provider || (local && contact.configuration)) && <span className="im-agent-card-provider">{[provider, local && contact.configuration && (contact.configuration.modelMode === "fixed" ? "固定模型" : "跟随本机默认")].filter(Boolean).join(" · ")}</span>}
        </div>
        <div className="im-agent-card-thinking"><span className="im-agent-card-label"><BrainCircuit size={14} aria-hidden="true" />思考深度</span><strong data-testid="im-agent-card-thinking">{thinking === "off" ? "关闭" : thinking || "尚未提供"}</strong></div>
      </div>
      <div className="im-agent-card-usage" data-testid="im-agent-card-quota" data-available={quota?.status === "available"}>
        <div className="im-agent-card-usage-heading"><span><Wallet size={14} aria-hidden="true" />账户额度{plan && <strong className="im-agent-card-plan">ChatGPT {plan}</strong>}</span>{quota?.checkedAt && <time dateTime={quota.checkedAt}>{quota.stale ? "上次读取" : "更新于"} {date(quota.checkedAt)}</time>}</div>
        {quota?.status === "available" ? <>
          {quota.windows.length > 0 && <div className="im-agent-card-windows">{quota.windows.map((window, index) => {
            const label = windowLabel(window.windowMinutes, index);
            const remaining = Math.round(window.remainingPercent * 10) / 10;
            return <div className="im-agent-card-window" key={index} data-low={remaining <= 20}>
              <div className="im-agent-card-balance"><span>{label}剩余 </span><strong>{remaining}<small>%</small></strong></div>
              <div className="im-agent-card-meter" role="meter" aria-label={`${label}剩余额度`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={remaining} data-testid="im-agent-card-meter"><span style={{ width: `${remaining}%` }} /></div>
              {window.resetsAt && <time dateTime={window.resetsAt}><Clock3 size={11} aria-hidden="true" />{date(window.resetsAt)} 重置</time>}
            </div>;
          })}</div>}
          {quota.credits && <div className="im-agent-card-credits">{quota.credits.unlimited ? "额度不限量（服务返回）" : <>余额 <strong>{quota.credits.balance}</strong> credits</>}</div>}
        </> : <p className="im-agent-card-no-quota"><CircleHelp size={17} strokeWidth={1.5} aria-hidden="true" />{quotaReasons[quota?.reason || "not_provided"] || quotaReasons.not_provided}</p>}
      </div>
    </div>
    {account?.historyAvailable && <AgentUsageDetails contactId={contact.id} quotaReadAt={quota?.checkedAt} />}
    <div className="im-agent-card-access-summary">
      <div className="im-agent-card-context">
        {!contact.agentOrigin && <span><LocationIcon size={14} aria-hidden="true" />{location}</span>}
        {contact.connectionType && <span><Link2 size={14} aria-hidden="true" />{contact.connectionType.toUpperCase()}</span>}
        {(deviceCapability || local) && <span data-testid="im-agent-card-access"><LockKeyhole size={13} aria-hidden="true" />{deviceCapability || "本机访问"}</span>}
      </div>
      {capabilities.length > 0 && <ul className="im-agent-card-capabilities" aria-label="接入能力" data-testid="im-agent-card-capabilities">
        {capabilities.map(({ Icon, label }) => <li key={label}><Icon size={13} aria-hidden="true" />{label}</li>)}
      </ul>}
    </div>
    {profile && <div className="im-a2a-profile" data-testid="im-a2a-profile">
      {profile.name !== contact.name && <strong>{profile.name}</strong>}
      {profile.description && <p>{profile.description}</p>}
      {profile.skills.length > 0 && <>
        <h3>技能</h3>
        <ul>{profile.skills.map((skill, index) => <li key={index} data-testid="im-a2a-skill">
          <strong>{skill.name}</strong>
          {skill.description && <p>{skill.description}</p>}
          {skill.examples.length > 0 && <ul aria-label="示例">{skill.examples.map((example, number) => <li key={number}>{example}</li>)}</ul>}
        </li>)}</ul>
      </>}
    </div>}
    <div className="im-agent-card-footer">
      <details className="im-agent-card-details" data-testid="im-agent-card-details">
        <summary data-testid="im-agent-card-details-toggle"><ChevronRight size={13} aria-hidden="true" />接入详情</summary>
        <dl>
          <div><dt>联系人标识</dt><dd>@{contact.handle}</dd></div>
          <div><dt>{contact.connectionType === "mcp" ? "工具接入" : "接入"}</dt><dd>{contact.providerName || "尚未确认"}</dd></div>
          {contact.connectionType === "mcp" && backend && <div><dt>对话助手</dt><dd>{backend}</dd></div>}
          {local && <div><dt>配置方式</dt><dd>{contact.configuration?.modelMode === "fixed" ? "固定模型" : "跟随本机默认"}{contact.configuration?.thinking && contact.configuration.thinking !== "follow" ? " · 独立思考深度" : " · 跟随默认深度"}</dd></div>}
        </dl>
        {capabilities.length === 0 && <p data-testid="im-agent-card-capabilities">接入能力尚未确认</p>}
        <p>模型和思考深度用于下次对话，实际执行以回复记录为准。</p>
        <p>同一账号下的多个 Agent 可能共用额度。</p>
      </details>
      {info?.checkedAt && <p className="im-agent-card-source" data-testid="im-agent-card-source">
        {(stale || quota?.stale) && <span>上次读取 · </span>}{info.source} · <time dateTime={info.checkedAt}>{date(info.checkedAt)}</time>
      </p>}
    </div>
    {contact.configurationError && <p className="im-agent-card-warning"><TriangleAlert size={14} aria-hidden="true" />{contact.configurationError}</p>}
    {error && <p className="im-agent-card-warning" role="alert" data-testid="im-agent-card-error"><TriangleAlert size={14} aria-hidden="true" />{error}</p>}
  </section>;
}
