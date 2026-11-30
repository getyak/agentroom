import { ChevronRight, Plus, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Avatar } from "./ContactAvatar";
import { Modal } from "./ConversationPanels";
import { Friends } from "./Friends";
import { ShareField } from "./FriendShare";
import { availabilityText } from "./MessengerDialogs";
import type { MatrixAction } from "./MatrixConversations";
import type { Contact } from "./types";
import "./my-profile.css";

export function MyProfile({ owner, agents, pending, matrix, matrixPending, onClose, onOpenAgent, onAddAgent, onApprovals }: {
  owner: Contact;
  agents: Contact[];
  pending: number;
  matrix?: { account: string; ready: boolean; agents?: { id: string; name: string }[]; act: MatrixAction };
  matrixPending?: boolean;
  onClose: () => void;
  onOpenAgent: (id: string) => void;
  onAddAgent: () => void;
  onApprovals: () => void;
}) {
  const [notice, setNotice] = useState("");
  const [matrixSaving, setMatrixSaving] = useState(false);
  const [showAgentRoom, setShowAgentRoom] = useState(false);
  const matrixProfile = Boolean(matrix && !showAgentRoom);
  const toggleMatrix = async (agentId: string, visible: boolean) => {
    if (!matrix || matrixSaving) return;
    setMatrixSaving(true);
    setNotice("");
    try { await matrix.act({ action: "profile-agent-set", expectedAccount: matrix.account, agentId, visible }); }
    catch (failure) { setNotice(failure instanceof Error ? failure.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, "") : "暂时无法更新名片"); }
    finally { setMatrixSaving(false); }
  };
  const renderAgentList = ({ publishedAgents, otherAgents, busy, onToggle, onHide }: {
    publishedAgents?: { id: string; name: string }[];
    otherAgents?: { id: string; name: string }[];
    busy: boolean;
    onToggle(id: string, visible: boolean): void;
    onHide(id: string): void;
  }) => (
        <section className="im-my-agents" aria-labelledby="im-my-agent-heading">
          <div className="im-my-section-heading">
            <h3 id="im-my-agent-heading">我的 Agent</h3>
            <button className="im-text-button" type="button" data-testid="im-me-add-agent" onClick={onAddAgent}><Plus size={16} />添加 Agent</button>
          </div>
          {agents.length || otherAgents?.length ? <>
            <p className="im-my-visibility-label">{matrixProfile ? "展示给已互加且完成身份核验的 Matrix 好友" :
              matrixPending ? "正在读取 Matrix 账号" : publishedAgents ? "展示给已互加的好友" : "登录 AgentRoom 后可设置好友可见性"}</p>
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
                  aria-label={`向${matrixProfile ? " Matrix" : ""}好友展示 ${agent.name}`} disabled={!publishedAgents || busy}
                  data-testid={`im-me-agent-visibility-${agent.id}`} onClick={() => onToggle(agent.id, !published)} />
              </div>;
            })}
            {!!otherAgents?.length && <div className="im-my-other-agents">
              <h4>{matrixProfile ? "本机列表中已找不到的 Agent" : "其他设备已展示的 Agent"}</h4>
              {otherAgents.map(agent => <div className="im-my-agent-row" key={agent.id}>
                <div className="im-my-row"><strong>{agent.name}</strong></div>
                <button className="im-my-visibility" type="button" role="switch" aria-checked="true"
                  aria-label={`停止向${matrixProfile ? " Matrix" : ""}好友展示 ${agent.name}`} disabled={busy}
                  data-testid={`im-me-agent-visibility-other-${agent.id}`} onClick={() => onHide(agent.id)} />
              </div>)}
            </div>}
          </> : <p className="im-field-hint">这台设备还没有找到 Agent。</p>}
        </section>
  );
  return <Modal title="我" className="im-dialog im-my-dialog" onClose={onClose}>
    <div className="im-my-content" data-testid="im-me">
      <section aria-label="个人资料">
        <div className="im-my-owner">
          <Avatar contact={owner} size="large" />
          <div><h3>{owner.name}</h3><small>本机个人资料</small></div>
        </div>
      </section>
      {matrix ? <>
        <div className="friends-panel" data-testid="im-me-matrix-account">
          <section className="friends-card">
            <ShareField label="Matrix 账号" value={matrix.account} testId="im-me-matrix-id" onCopied={setNotice} copyOnClick />
            {notice && <small role="status">{notice}</small>}
            {!matrix.agents && matrixProfile && <small role="status">正在核对 Matrix 账号和设备。</small>}
            <button type="button" className="friends-text" data-testid="im-me-switch-profile-source" onClick={() => setShowAgentRoom(current => !current)}>
              {showAgentRoom ? "返回 Matrix 名片" : "管理 AgentRoom 好友名片"}
            </button>
          </section>
        </div>
        {matrixProfile
          ? renderAgentList({ publishedAgents: matrix.agents, otherAgents: matrix.agents?.filter(card => !agents.some(agent => agent.id === card.id)),
            busy: !matrix.ready || matrixSaving, onToggle: (id, visible) => void toggleMatrix(id, visible), onHide: id => void toggleMatrix(id, false) })
          : <Friends accountOnly shareProfile ownerName={owner.name === "你" ? "" : owner.name} renderAgentList={renderAgentList} />}
      </> : matrixPending ? renderAgentList({ busy: true, onToggle: () => {}, onHide: () => {} }) :
        <Friends accountOnly shareProfile ownerName={owner.name === "你" ? "" : owner.name} renderAgentList={renderAgentList} />}
      <button className="im-my-row im-my-approvals" type="button" onClick={onApprovals} data-testid="im-me-approvals">
        <ShieldCheck size={19} aria-hidden="true" /><span><strong>审批记录</strong>{pending > 0 && <small>{pending} 项待处理</small>}</span><ChevronRight size={16} aria-hidden="true" />
      </button>
    </div>
  </Modal>;
}
