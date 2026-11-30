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
        <Friends accountOnly shareProfile ownerName={owner.name === "你" ? "" : owner.name} />
      </section>
      <section className="im-my-agents" aria-labelledby="im-my-agent-heading">
        <div className="im-my-section-heading">
          <h3 id="im-my-agent-heading">我的 Agent</h3>
          <button className="im-text-button" type="button" data-testid="im-me-add-agent" onClick={onAddAgent}><Plus size={16} />添加 Agent</button>
        </div>
        {agents.length ? agents.map(agent => <button className="im-my-row" type="button" key={agent.id}
          data-testid={`im-me-agent-${agent.id}`} onClick={() => onOpenAgent(agent.id)}>
          <Avatar size="small" contact={agent} />
          <span><strong>{agent.name}</strong><small>{agent.configurationError || [
            agent.providerName === agent.name ? "" : agent.providerName,
            availabilityText[agent.availability],
          ].filter(Boolean).join(" · ")}</small></span>
          <ChevronRight size={16} aria-hidden="true" />
        </button>) : <p className="im-field-hint">添加 Agent 后，可以分别管理身份、工具权限和运行安排。</p>}
      </section>
      <button className="im-my-row im-my-approvals" type="button" onClick={onApprovals} data-testid="im-me-approvals">
        <ShieldCheck size={19} aria-hidden="true" /><span><strong>审批记录</strong>{pending > 0 && <small>{pending} 项待处理</small>}</span><ChevronRight size={16} aria-hidden="true" />
      </button>
    </div>
  </Modal>;
}
