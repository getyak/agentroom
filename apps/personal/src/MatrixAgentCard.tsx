import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUpRight, ChevronRight, UserPlus, X } from "lucide-react";
import { AgentOriginTag } from "./AgentOriginTag";
import { Avatar, type AvatarContact } from "./ContactAvatar";
import { Modal } from "./ConversationPanels";
import { matrixContactCardId, type MatrixAgentCard as AgentCard, type MatrixContactCard } from "./matrix-contract";

function CardHeading({ name, label, portrait, testId, onRemove }: {
  name: string; label?: string; portrait: AvatarContact; testId?: string; onRemove?: () => void;
}) {
  return <span className="matrix-agent-card-heading">
    <Avatar contact={portrait} size="small" />
    <span className="matrix-agent-card-name"><strong dir="auto">{name}</strong>{label && <small>{label}</small>}</span>
    {onRemove && <button className="im-icon" type="button" aria-label={`移除 ${name} 名片`}
      data-testid={testId} onClick={onRemove}><X size={16} /></button>}
  </span>;
}

export function MatrixAgentCard({ card, onRemove, onOpen }: {
  card: AgentCard; onRemove?: () => void; onOpen?: (signal: AbortSignal) => Promise<void>;
}) {
  const openingRequest = useRef<AbortController | undefined>(undefined);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => () => openingRequest.current?.abort(), []);
  const { portrait, origin, model, provider, skills } = card.details ?? {};
  const brand = portrait?.brand;
  const avatarAgent = brand === "codex" || brand === "claude" || brand === "pi" || brand === "gemini" || brand === "opencode" || brand === "agentroom"
    ? brand : undefined;
  const avatarService = brand === "grokbot" || brand === "muse" || brand === "dots" || brand === "cue" ? brand : undefined;
  async function open() {
    if (!onOpen || openingRequest.current) return;
    const request = new AbortController();
    openingRequest.current = request;
    setOpening(true);
    setError("");
    try { await onOpen(request.signal); }
    catch (failure) {
      if (!request.signal.aborted) setError(failure instanceof Error ? failure.message : "暂时无法打开这个 Agent");
    } finally {
      if (openingRequest.current === request) {
        openingRequest.current = undefined;
        setOpening(false);
      }
    }
  }

  function closeDetails() {
    openingRequest.current?.abort();
    openingRequest.current = undefined;
    setOpening(false);
    setError("");
    setDetailsOpen(false);
  }

  const avatar: AvatarContact = {
    kind: "agent", name: card.name, color: portrait?.color || "teal", id: card.name,
    avatarAgent, avatarService, avatarDataUrl: portrait?.image, avatar: portrait?.avatar ?? null, icon: portrait?.icon,
  };
  const heading = <CardHeading name={card.name} label="Agent 名片" testId="matrix-agent-card-remove" onRemove={onRemove} portrait={avatar} />;
  const profile = <>
    {card.description && <p dir="auto">{card.description}</p>}
    {(origin || model || provider) && <div className="matrix-agent-card-facts" data-testid="matrix-agent-card-facts">
      {origin && <AgentOriginTag origin={origin} />}
      {model && <small dir="auto">配置模型 {model}</small>}
      {provider && <small dir="auto">{provider}</small>}
    </div>}
    {skills?.length ? <ul className="matrix-agent-card-skills" aria-label="技能">{skills.map(skill => <li dir="auto" key={skill}>{skill}</li>)}</ul> : null}
  </>;
  if (onRemove) return <div className="matrix-agent-card matrix-agent-card-draft" data-testid="matrix-agent-card-draft">{heading}{profile}</div>;

  return <>
    <button className="matrix-agent-card matrix-agent-card-preview" type="button" data-testid="matrix-agent-card"
      aria-haspopup="dialog" onClick={() => setDetailsOpen(true)}>
      <span className="matrix-agent-card-summary">
        {heading}<ChevronRight size={16} aria-hidden="true" />
      </span>
      {card.description && <span className="matrix-agent-card-description" dir="auto">{card.description}</span>}
    </button>
    {detailsOpen && <Modal title="Agent 名片" className="im-dialog matrix-message-dialog matrix-card-dialog" onClose={closeDetails}>
      <div className="matrix-agent-card matrix-agent-card-profile" data-testid="matrix-agent-card-details">
        <CardHeading name={card.name} portrait={avatar} />
        {profile}
        {onOpen && <button className="matrix-agent-card-open" type="button" data-testid="matrix-agent-card-open"
          onClick={() => void open()} disabled={opening}>{opening ? "正在打开…" : "打开 Agent 对话"}<ArrowUpRight size={15} aria-hidden="true" /></button>}
        {error && <small role="status">{error}</small>}
      </div>
    </Modal>}
  </>;
}

export function MatrixSharedContactCard({ card, onRemove, onAdd, action, status }: {
  card: MatrixContactCard; onRemove?: () => void; onAdd?: () => Promise<void>;
  action?: { label: string; run: () => void }; status?: ReactNode;
}) {
  const account = matrixContactCardId(card);
  const request = useRef(false);
  const [confirm, setConfirm] = useState(false);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState("");
  async function add() {
    if (!onAdd || request.current) return;
    request.current = true;
    setSending(true);
    setError("");
    try {
      await onAdd();
      setSent(true);
      setConfirm(false);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "好友申请发送失败");
    } finally {
      request.current = false;
      setSending(false);
    }
  }
  return <div className={`matrix-agent-card${onRemove ? " matrix-agent-card-draft" : ""}`}
    data-testid={onRemove ? "matrix-contact-card-draft" : "matrix-shared-contact-card"}>
    <CardHeading name={card.name} label="联系人名片" testId="matrix-contact-card-remove" onRemove={onRemove}
      portrait={{ id: account, name: card.name, kind: "human", color: "teal" }} />
    <p className="matrix-card-account" dir="ltr">{account}</p>
    {action ? <button className="matrix-agent-card-open" type="button" data-testid="matrix-shared-contact-open"
      onClick={action.run}>{action.label}<ArrowUpRight size={15} aria-hidden="true" /></button> :
      status || sent ? <small role="status" data-testid="matrix-shared-contact-status">{status || "好友申请已发送"}</small> :
      onAdd && <button className="matrix-agent-card-open" type="button" data-testid="matrix-shared-contact-add"
        onClick={() => { setError(""); setConfirm(true); }}>添加好友<UserPlus size={15} aria-hidden="true" /></button>}
    {confirm && <Modal title="添加好友" className="im-dialog matrix-discard-dialog" onClose={() => { if (!request.current) setConfirm(false); }}>
      <div className="matrix-discard-body">
        <p>向 <strong dir="auto">{card.name}</strong> 发送好友申请</p>
        <p className="matrix-card-account" dir="ltr">{account}</p>
        {error && <p role="alert">{error}</p>}
        <div className="matrix-discard-actions">
          <button className="im-secondary" type="button" disabled={sending} onClick={() => setConfirm(false)}>返回</button>
          <button className="im-primary" type="button" disabled={sending} data-testid="matrix-shared-contact-confirm"
            onClick={() => void add()}>{sending ? "正在发送…" : "发送申请"}</button>
        </div>
      </div>
    </Modal>}
  </div>;
}
