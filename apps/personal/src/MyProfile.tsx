import { ChevronRight, Plus, ShieldCheck } from "lucide-react";
import { Avatar } from "./ContactAvatar";
import { Modal } from "./ConversationPanels";
import { Friends } from "./Friends";
import { availabilityText } from "./MessengerDialogs";
import type { Contact } from "./types";
import "./my-profile.css";

export function MyProfile({ owner, agents, pending, onClose, onOpenAgent, onAddAgent, onApprovals }: {
  owner: Contact;
  agents: Contact[];
  pending: number;
  onClose: () => void;
  onOpenAgent: (id: string) => void;
  onAddAgent: () => void;
  onApprovals: () => void;
}) {
  return <Modal title="我" className="im-dialog im-my-dialog" onClose={onClose}>
    <div className="im-my-content" data-testid="im-me">
      <section aria-label="个人资料">
        <div className="im-my-owner">
          <Avatar contact={owner} size="large" />
          <div><h3>{owner.name}</h3><small>本机个人资料</small></div>
        </div>
      </section>
      <Friends accountOnly shareProfile ownerName={owner.name === "你" ? "" : owner.name} renderAgentList={({ publishedAgents, otherAgents, busy, onToggle, onHide }) =>
        <section className="im-my-agents" aria-labelledby="im-my-agent-heading">
          <div className="im-my-section-heading">
            <h3 id="im-my-agent-heading">我的 Agent</h3>
            <button className="im-text-button" type="button" data-testid="im-me-add-agent" onClick={onAddAgent}><Plus size={16} />添加 Agent</button>
          </div>
          {agents.length || otherAgents?.length ? <>
            <p className="im-my-visibility-label">{publishedAgents ? "展示给已互加的好友" : "登录 AgentRoom 后可设置好友可见性"}</p>
            {agents.map(agent => {
              const published = publishedAgents?.find(item => item.id === agent.id);
              return <div className="im-my-agent-row" key={agent.id}>
                <button className="im-my-row" type="button" data-testid={`im-me-agent-${agent.id}`} onClick={() => onOpenAgent(agent.id)}>
                  <Avatar size="small" contact={agent} />
                  <span><strong>{agent.name}</strong><small>{agent.configurationError || [
                    agent.providerName === agent.name ? "" : agent.providerName,
                    availabilityText[agent.availability],
                  ].filter(Boolean).join(" · ")}</small>
                  {published && published.name !== agent.name && <small>名片显示为 {published.name}</small>}</span>
                </button>
                <button className="im-my-visibility" type="button" role="switch" aria-checked={Boolean(published)}
                  aria-label={`向好友展示 ${agent.name}`} disabled={!publishedAgents || busy}
                  data-testid={`im-me-agent-visibility-${agent.id}`} onClick={() => onToggle(agent.id, !published)} />
              </div>;
            })}
            {!!otherAgents?.length && <div className="im-my-other-agents">
              <h4>其他设备已展示的 Agent</h4>
              {otherAgents.map(agent => <div className="im-my-agent-row" key={agent.id}>
                <div className="im-my-row"><strong>{agent.name}</strong></div>
                <button className="im-my-visibility" type="button" role="switch" aria-checked="true"
                  aria-label={`向好友展示其他设备的 ${agent.name}`} disabled={busy}
                  data-testid={`im-me-agent-visibility-other-${agent.id}`} onClick={() => onHide(agent.id)} />
              </div>)}
            </div>}
          </> : <p className="im-field-hint">这台设备还没有找到 Agent。</p>}
        </section>
      } />
      <button className="im-my-row im-my-approvals" type="button" onClick={onApprovals} data-testid="im-me-approvals">
        <ShieldCheck size={19} aria-hidden="true" /><span><strong>审批记录</strong>{pending > 0 && <small>{pending} 项待处理</small>}</span><ChevronRight size={16} aria-hidden="true" />
      </button>
    </div>
  </Modal>;
}
