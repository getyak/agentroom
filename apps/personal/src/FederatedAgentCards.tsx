import { MessageCircle, ShieldCheck } from "lucide-react";
import { Avatar } from "./ContactAvatar";
import { AgentOriginTag } from "./AgentOriginTag";
import type { FederatedAgentCandidate, FederatedAgentCard, FederatedAgentSelection, FederatedRemoteAgentCard } from "./federated-agent-contract";
import "./friend-share.css";

const availabilityLabel = { ready: "最近可用", unavailable: "最近不可用", unknown: "状态未确认" };
const capabilityLabel = { conversation: "对话", "read-only": "只读协作" };

function CardIdentity({ agent, onIdentity, friend }: { agent: FederatedAgentCard | FederatedAgentCandidate; onIdentity?(): void; friend?: boolean }) {
  const avatar = <Avatar contact={{ id: agent.agentId, kind: "agent", name: agent.name, color: agent.avatar?.palette ?? "teal", avatar: agent.avatar }} size="small" />;
  const Capability = agent.capability === "conversation" ? MessageCircle : ShieldCheck;
  return <span className="friends-directory-identity">
    {onIdentity ? <button className="im-icon" type="button" aria-label={`查看 ${agent.name} 的身份`} data-testid="matrix-agent-identity-open" onClick={onIdentity}>{avatar}</button> : avatar}
    <span><span className="agent-title-with-origin"><strong>{agent.name}</strong>{friend && <AgentOriginTag origin="friend" />}</span><small className="friends-directory-facts">
      <span><Capability size={12} aria-hidden="true" />{capabilityLabel[agent.capability]}</span>
      <span><i data-availability={agent.availability} aria-hidden="true" />{availabilityLabel[agent.availability]}</span>
    </small></span>
  </span>;
}

export function FederatedAgentCards({ cards, onCall, onIdentity }: {
  cards: readonly FederatedRemoteAgentCard[]; onCall?(card: FederatedRemoteAgentCard): void; onIdentity?(card: FederatedRemoteAgentCard): void;
}) {
  return <section className="friends-list" aria-label="好友展示的 Agent" data-testid="federated-agent-cards">
    {cards.length ? cards.map(card => <article className="friends-card friends-directory-card" key={card.targetKey} data-testid="federated-agent-card">
      <header>
        <CardIdentity agent={card} friend onIdentity={onIdentity ? () => onIdentity(card) : undefined} />
        {onCall && <button className="friends-button" type="button" data-testid="federated-agent-call-open" disabled={card.availability !== "ready"}
          onClick={() => onCall(card)}><MessageCircle size={14} aria-hidden="true" />打开对话</button>}
      </header>
      {card.skills.length > 0 && <ul className="friends-directory-skills" aria-label="已公开技能">{card.skills.map((skill, index) => <li key={index}>{skill}</li>)}</ul>}
    </article>) : <small>这位好友未展示 Agent。</small>}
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
    {candidates.length ? candidates.map(candidate => {
      const selection = selections.find(item => item.agentId === candidate.agentId);
      const availableFiles = candidate.identityFiles ?? [];
      const savedFiles = selection?.identityFiles ?? [];
      const paths = [...new Set([...availableFiles, ...savedFiles].map(file => file.path))];
      return <div key={candidate.agentId} data-testid="federated-agent-option">
        <label><input type="checkbox" checked={Boolean(selection)} data-testid="federated-agent-select" onChange={event => {
          onChange(event.target.checked ? [...selections, { agentId: candidate.agentId, skillIds: [] }] : selections.filter(item => item.agentId !== candidate.agentId));
        }} /><CardIdentity agent={candidate} /></label>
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
