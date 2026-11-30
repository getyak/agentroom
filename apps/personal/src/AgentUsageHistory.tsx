import { useEffect, useState } from "react";
import { ChevronRight } from "lucide-react";
import { api, RequestError } from "./api";
import type { AgentUsage } from "./types";

const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const exact = new Intl.NumberFormat("zh-CN");

function AgentUsageHistory({ contactId }: { contactId: string }) {
  const [usage, setUsage] = useState<AgentUsage | null>(null);
  const [failed, setFailed] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    api<AgentUsage>(`/contacts/${contactId}/usage`).then(
      result => { if (active) setUsage(result); },
      error => { if (active) setFailed(error instanceof RequestError ? error.message : "暂时无法读取用量"); },
    );
    return () => { active = false; };
  }, [contactId, attempt]);

  if (failed) return <p className="im-agent-card-history-state" role="status">{failed}。 <button type="button" data-testid="im-agent-card-history-retry" onClick={() => { setFailed(""); setAttempt(value => value + 1); }}>重试</button></p>;
  if (!usage) return <p className="im-agent-card-history-state" role="status">正在读取用量…</p>;
  if (!usage.days.length) return <p className="im-agent-card-history-state" role="status">服务尚未返回这 7 天的逐日用量。</p>;

  const highest = Math.max(1, ...usage.days.map(day => day.tokens));
  return <div className="im-agent-card-history-data" data-testid="im-agent-card-history-data">
    <ul aria-label="Codex 账户逐日 token 用量">
      {usage.days.map(day => {
        const label = day.date.slice(5).replace("-", "/");
        return <li key={day.date} aria-label={`${label}，${exact.format(day.tokens)} tokens`} title={`${exact.format(day.tokens)} tokens`}>
          <time dateTime={day.date}>{label}</time>
          <span className="im-agent-card-history-track" aria-hidden="true"><span style={{ width: `${100 * day.tokens / highest}%` }} /></span>
          <span>{compact.format(day.tokens)}</span>
        </li>;
      })}
    </ul>
    <small>账户 token 用量 · 按 UTC 日期统计</small>
  </div>;
}

export function AgentUsageDetails({ contactId, quotaReadAt }: { contactId: string; quotaReadAt?: string | null }) {
  const [open, setOpen] = useState(false);
  return <details className="im-agent-card-details im-agent-card-history" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary data-testid="im-agent-card-history-toggle"><ChevronRight size={13} aria-hidden="true" />近 7 天用量</summary>
    {open && <AgentUsageHistory key={JSON.stringify([contactId, quotaReadAt])} contactId={contactId} />}
  </details>;
}
