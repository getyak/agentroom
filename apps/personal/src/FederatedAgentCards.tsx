import { MessageCircle, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";
import { Avatar } from "./ContactAvatar";
import type { FederatedAgentCandidate, FederatedAgentCard, FederatedAgentSelection, FederatedOutgoingCall, FederatedRemoteAgentCard } from "./federated-agent-contract";
import "./friend-share.css";

const availabilityLabel = { ready: "最近可用", unavailable: "最近不可用", unknown: "状态未确认" };
const availabilityRank = { ready: 0, unknown: 1, unavailable: 2 };
const capabilityLabel = { conversation: "对话", "read-only": "只读协作" };
const compareAgentCards = (a: FederatedAgentCard | FederatedAgentCandidate, b: FederatedAgentCard | FederatedAgentCandidate) =>
  availabilityRank[a.availability] - availabilityRank[b.availability] || a.name.localeCompare(b.name, "zh-CN") || a.agentId.localeCompare(b.agentId);

function DirectoryIdentity({ id, name, avatar, onIdentity, children }: Pick<FederatedAgentCard, "name" | "avatar"> & {
  id: string; onIdentity?(): void; children: ReactNode;
}) {
  const portrait = <Avatar contact={{ id, kind: "agent", name, color: avatar?.palette ?? "teal", avatar }} size="small" />;
  return <span className="friends-directory-identity">
    {onIdentity ? <button className="im-icon" type="button" aria-label={`查看 ${name} 的身份`} data-testid="matrix-agent-identity-open" onClick={onIdentity}>{portrait}</button> :
      <span className="friends-directory-portrait" aria-hidden="true">{portrait}</span>}
    <span><span className="agent-title-with-origin"><strong dir="auto">{name}</strong></span><small className="friends-directory-facts">{children}</small></span>
  </span>;
}

function CardCapability({ capability }: { capability: FederatedAgentCard["capability"] }) {
  const Capability = capability === "conversation" ? MessageCircle : ShieldCheck;
  return <span><Capability size={12} aria-hidden="true" />{capabilityLabel[capability]}</span>;
}

function CardAvailability({ availability }: { availability: FederatedAgentCard["availability"] }) {
  return <span data-testid="federated-agent-status" data-status={availability}>
    <i data-availability={availability} aria-hidden="true" />{availabilityLabel[availability]}
  </span>;
}

export function FederatedAgentCards({ cards = [], names = [], outgoing = [], waiting, onCall, onIdentity }: {
  cards?: readonly FederatedRemoteAgentCard[]; names?: readonly string[];
  outgoing?: readonly FederatedOutgoingCall[]; waiting?: string;
  onCall?(card: FederatedRemoteAgentCard): void; onIdentity?(card: FederatedRemoteAgentCard): void;
}) {
  const directoryNames = new Set(cards.map(card => card.name));
  const namesOnly = [...new Set(names)].filter(name => !directoryNames.has(name));
  return <section className="contact-agent-directory" aria-label="好友的 Agent" data-testid="federated-agent-cards">
    <h3>好友的 Agent</h3>
    {onCall && cards.some(card => card.availability === "ready") && <p className="contact-agent-hint">首次对话需要好友审批。</p>}
    {(cards.length > 0 || namesOnly.length > 0) && <ul className="contact-agent-list" role="list" data-testid="matrix-friend-agent-profile">
      {[...cards].sort(compareAgentCards).map(card => {
        const previous = outgoing.findLast(call => call.targetKey === card.targetKey);
        const awaiting = previous && (previous.state === "pending" || previous.state === null);
        const hasConversation = previous && !["denied", "expired", "revoked"].includes(previous.state ?? "");
        const action = awaiting ? "查看申请" : hasConversation ? "继续对话" : card.availability === "ready" ? "申请对话" : "查看对话";
        return <li className="contact-agent-entry" key={`card:${card.targetKey}`} data-testid="federated-agent-card">
          <div className="contact-agent-entry-main">
            <DirectoryIdentity id={card.agentId} name={card.name} avatar={card.avatar}
              onIdentity={onIdentity && card.identityFiles?.length ? () => onIdentity(card) : undefined}>
              <CardAvailability availability={card.availability} />
              <CardCapability capability={card.capability} />
              {awaiting && <span>{previous.state === "pending" ? "等待好友审批" : "申请待确认"}</span>}
            </DirectoryIdentity>
            {card.skills.length > 0 && <ul className="friends-directory-skills" aria-label="已公开技能">{card.skills.map(skill => <li key={skill}>{skill}</li>)}</ul>}
          </div>
          {onCall && (card.availability === "ready" || previous) && <button className="contact-agent-action" type="button"
            data-testid="federated-agent-call-open" aria-label={`${card.name}：${action}`}
            onClick={() => onCall(card)}>{action}</button>}
        </li>;
      })}
      {namesOnly.map(name => <li className="contact-agent-entry" key={`name:${name}`} data-testid="federated-agent-card">
        <span><strong dir="auto">{name}</strong><small>仅展示</small></span>
      </li>)}
    </ul>}
    {waiting ? <p className="contact-agent-empty" role="status" data-testid="matrix-agents-waiting">{waiting}</p> :
      cards.length === 0 && namesOnly.length === 0 && <p className="contact-agent-empty" role="status">这位好友暂无可见的 Agent。</p>}
  </section>;
}

export function FederatedAgentSelector({ candidates, selections, onChange, disabled }: {
  candidates: readonly FederatedAgentCandidate[];
  selections: readonly FederatedAgentSelection[];
  onChange(selections: FederatedAgentSelection[]): void;
  disabled?: boolean;
}) {
  return <fieldset className="friends-options" data-testid="federated-agent-selector" disabled={disabled}>
    <legend>向这位好友展示</legend>
    {candidates.length ? [...candidates].sort(compareAgentCards).map(candidate => {
      const selection = selections.find(item => item.agentId === candidate.agentId);
      const availableFiles = candidate.identityFiles ?? [];
      const savedFiles = selection?.identityFiles ?? [];
      const paths = [...new Set([...availableFiles, ...savedFiles].map(file => file.path))];
      return <div key={candidate.agentId} data-testid="federated-agent-option">
        <label><input type="checkbox" checked={Boolean(selection)} data-testid="federated-agent-select" onChange={event => {
          onChange(event.target.checked ? [...selections, { agentId: candidate.agentId, skillIds: [] }] : selections.filter(item => item.agentId !== candidate.agentId));
        }} /><DirectoryIdentity id={candidate.agentId} name={candidate.name} avatar={candidate.avatar}>
          <CardCapability capability={candidate.capability} /><CardAvailability availability={candidate.availability} />
        </DirectoryIdentity></label>
        {selection && candidate.skills.length > 0 && <details>
          <summary>可公开的技能名称</summary>
          {candidate.skills.map(skill => <label key={skill.id}>
            <input type="checkbox" checked={selection.skillIds.includes(skill.id)} data-testid="federated-agent-skill-select"
              disabled={!selection.skillIds.includes(skill.id) && selection.skillIds.length >= 20} onChange={event => {
                const skillIds = event.target.checked ? [...selection.skillIds, skill.id] : selection.skillIds.filter(id => id !== skill.id);
                onChange(selections.map(item => item.agentId === candidate.agentId ? { ...item, skillIds } : item));
              }} />{skill.name}
          </label>)}
        </details>}
        {selection && paths.length > 0 && <details>
          <summary data-testid="matrix-agent-identity-share-open">分享身份文件版本</summary>
          {paths.map(path => {
            const current = availableFiles.find(file => file.path === path);
            const pinned = savedFiles.find(file => file.path === path);
            const choose = (next?: typeof current) => {
              const identityFiles = [...savedFiles.filter(file => file.path !== path), ...(next ? [next] : [])];
              onChange(selections.map(item => item.agentId === candidate.agentId
                ? { ...item, identityFiles, allowTemplateImport: identityFiles.length ? item.allowTemplateImport : undefined } : item));
            };
            return <div key={path}>
              <label><input type="checkbox" data-testid="matrix-agent-identity-share" checked={!!pinned} disabled={!pinned && !current}
                onChange={event => choose(event.target.checked ? current : undefined)} />{path} · 第 {(pinned ?? current)?.revision} 版</label>
              {pinned && current && pinned.revision !== current.revision && <button type="button" className="friends-text" data-testid="matrix-agent-identity-share-update"
                onClick={() => choose(current)}>分享第 {current.revision} 版</button>}
            </div>;
          })}
          {savedFiles.length > 0 && <label><input type="checkbox" checked={selection.allowTemplateImport === true} data-testid="matrix-agent-template-share"
            onChange={event => onChange(selections.map(item => item.agentId === candidate.agentId
              ? { ...item, allowTemplateImport: event.target.checked } : item))} />允许这位好友用已选文件创建自己的 Agent</label>}
        </details>}
      </div>;
    }) : <small>还没有可以展示的 Agent。</small>}
  </fieldset>;
}
