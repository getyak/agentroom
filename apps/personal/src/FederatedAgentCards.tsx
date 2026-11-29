import { Avatar } from "./ContactAvatar";
import type { FederatedAgentCandidate, FederatedAgentCard, FederatedAgentSelection, FederatedRemoteAgentCard } from "./federated-agent-contract";

const availabilityLabel = { ready: "最近可用", unavailable: "最近不可用", unknown: "状态未确认" };
const capabilityLabel = { conversation: "对话", "read-only": "只读协作" };

function CardIdentity({ agent }: { agent: FederatedAgentCard | FederatedAgentCandidate }) {
  return <span className="friends-row">
    <Avatar contact={{ id: agent.agentId, kind: "agent", name: agent.name, color: agent.avatar?.palette ?? "teal", avatar: agent.avatar }} size="small" />
    <span><strong>{agent.name}</strong><small>{capabilityLabel[agent.capability]} · {availabilityLabel[agent.availability]}</small></span>
  </span>;
}

export function FederatedAgentCards({ cards, onCall }: { cards: readonly FederatedRemoteAgentCard[]; onCall?(card: FederatedRemoteAgentCard): void }) {
  return <section className="friends-list" aria-label="好友展示的 Agent" data-testid="federated-agent-cards">
    {cards.length ? cards.map(card => <article className="friends-card" key={card.targetKey} data-testid="federated-agent-card">
      <CardIdentity agent={card} />
      {card.skills.length > 0 && <small>已公开技能 · {card.skills.join("、")}</small>}
      {onCall && <button className="friends-button" type="button" data-testid="federated-agent-call-open" disabled={card.availability !== "ready"}
        onClick={() => onCall(card)}>打开对话</button>}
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
      return <div key={candidate.agentId}>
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
      </div>;
    }) : <small>还没有可以展示的 Agent。</small>}
  </fieldset>;
}
