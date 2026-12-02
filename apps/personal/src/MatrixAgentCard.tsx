import { useState } from "react";
import { ArrowUpRight, Bot, X } from "lucide-react";
import type { MatrixAgentCard as AgentCard } from "./matrix-contract";

export function MatrixAgentCard({ card, onRemove, onOpen }: {
  card: AgentCard; onRemove?: () => void; onOpen?: () => Promise<void>;
}) {
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  async function open() {
    if (!onOpen || opening) return;
    setOpening(true);
    setError("");
    try { await onOpen(); }
    catch (failure) { setError(failure instanceof Error ? failure.message : "暂时无法打开这个 Agent"); }
    finally { setOpening(false); }
  }

  return <div className={`matrix-agent-card${onRemove ? " matrix-agent-card-draft" : ""}`}
    data-testid={onRemove ? "matrix-agent-card-draft" : "matrix-agent-card"}>
    <div className="matrix-agent-card-heading">
      <span className="matrix-agent-card-icon" aria-hidden="true"><Bot size={21} strokeWidth={1.7} /></span>
      <span className="matrix-agent-card-name"><small>Agent 名片</small><strong dir="auto">{card.name}</strong></span>
      {onRemove && <button className="im-icon" type="button" aria-label={`移除 ${card.name} 名片`}
        data-testid="matrix-agent-card-remove" onClick={onRemove}><X size={16} /></button>}
    </div>
    {card.description && <p dir="auto">{card.description}</p>}
    {onOpen && <button className="matrix-agent-card-open" type="button" data-testid="matrix-agent-card-open"
      onClick={() => void open()} disabled={opening}>{opening ? "正在打开…" : "查看 Agent"}<ArrowUpRight size={15} aria-hidden="true" /></button>}
    {error && <small role="status">{error}</small>}
  </div>;
}
