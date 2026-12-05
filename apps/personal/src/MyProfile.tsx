import { ChevronRight, Plus, Share2, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Avatar } from "./ContactAvatar";
import { agentDirectoryGroup, compareDirectoryContacts, contactDisplayName } from "./contact-directory.mjs";
import { Modal } from "./ConversationPanels";
import { Friends } from "./Friends";
import { ShareField } from "./FriendShare";
import { availabilityText } from "./MessengerDialogs";
import type { MatrixAction } from "./MatrixConversations";
import type { Contact } from "./types";
import "./my-profile.css";

export function MyProfile({ owner, agents, pending, matrix, matrixPending, startSignIn, onClose, onOpenAgent, onAddAgent, onAddFriend, onAccountSettings, onAgentSharing, onApprovals }: {
  owner: Contact;
  agents: Contact[];
  pending: number;
  matrix?: { account: string; ready: boolean; identityReady?: boolean; agents?: { id: string; name: string }[]; act: MatrixAction };
  matrixPending?: boolean;
  startSignIn?: boolean;
  onAddFriend: () => void;
  onAccountSettings: () => void;
  onAgentSharing?: () => void;
  onClose: () => void;
  onOpenAgent: (id: string) => void;
  onAddAgent: () => void;
  onApprovals: () => void;
}) {
  const [notice, setNotice] = useState("");
  const [matrixSaving, setMatrixSaving] = useState(false);
  const [showAgentRoom, setShowAgentRoom] = useState(false);
  const matrixProfile = Boolean(matrix && !showAgentRoom);
  const orderedAgents = [...agents].sort(compareDirectoryContacts);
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
          {matrix && <div className="im-my-agent-source">
            <span>{matrixProfile ? "加密好友" : "Pile In 好友"}</span>
            <button type="button" className="im-text-button" data-testid="im-me-switch-profile-source" onClick={() => setShowAgentRoom(current => !current)}>
              {matrixProfile ? "管理 Pile In 好友名片" : "返回加密好友名片"}
            </button>
          </div>}
          {agents.length || otherAgents?.length ? <>
            <p className="im-my-visibility-label">{matrixProfile ? "已核验的好友可见。首次对话申请由你审批。" :
              publishedAgents ? "展示名称给已互加的好友。访客看到的代表 Agent 在「编辑名片」里选择。" : "登录 Pile In 后可设置好友可见性。"}</p>
            {orderedAgents.map(agent => {
              const published = publishedAgents?.find(item => item.id === agent.id);
              const canShow = !matrixProfile || (agent.added !== false && agent.federatedVisibility !== "private" && !agent.externalGuest && !agent.groupLegacy);
              const name = contactDisplayName(agent);
              const status = agent.availability === "ready" || agent.configurationError
                ? ({ ready: "可用", offline: "暂不可用", setup: "待配置" })[agentDirectoryGroup(agent)]
                : availabilityText[agent.availability];
              return <div className="im-my-agent-row" key={agent.id}>
                <button className="im-my-row" type="button" data-testid={`im-me-agent-${agent.id}`} onClick={() => onOpenAgent(agent.id)}>
                  <Avatar size="small" contact={agent} />
                  <span><strong>{name}</strong><small title={agent.configurationError}>{matrixProfile && !canShow ? (agent.federatedVisibility === "private" ? "私密 Agent" : "添加后可展示") : status}</small>
                  {published && published.name !== agent.name && <small>名片显示为 {published.name}</small>}</span>
                </button>
                {canShow && publishedAgents && <span className="im-my-visibility-state">
                  {published ? "名称已展示" : "未展示"}
                </span>}
                <button className="im-my-visibility" type="button" role="switch" aria-checked={Boolean(published)}
                  aria-label={`向${matrixProfile ? " Matrix" : ""}好友展示 ${name}`} disabled={!publishedAgents || busy || !canShow}
                  data-testid={`im-me-agent-visibility-${agent.id}`} onClick={() => onToggle(agent.id, !published)} />
              </div>;
            })}
            {!!otherAgents?.length && <div className="im-my-other-agents">
              <h4>{matrixProfile ? "本机列表中已找不到的 Agent" : "其他设备已展示的 Agent"}</h4>
              {[...otherAgents].sort((a, b) => a.name.localeCompare(b.name, "zh-CN") || a.id.localeCompare(b.id)).map(agent => <div className="im-my-agent-row" key={agent.id}>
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
      <Friends accountOnly shareProfile
        profileHome={{ owner, startSignIn, hasMatrix: Boolean(matrix), onAddFriend }}
        renderAgentList={props => matrixProfile && matrix
          ? renderAgentList({ publishedAgents: matrix.agents, otherAgents: matrix.agents?.filter(card => !agents.some(agent => agent.id === card.id)),
            busy: !matrix.ready || matrixSaving, onToggle: (id, visible) => void toggleMatrix(id, visible), onHide: id => void toggleMatrix(id, false) })
          : renderAgentList(props)} />
      {(matrix || matrixPending) && <section className="im-my-crypto" data-testid="im-me-matrix-account">
        <div className="im-my-account-heading">
          <div><strong>加密聊天</strong><small role="status">{matrix?.ready ? matrix.identityReady === false ? "加密身份等待设置" : "已连接" : matrix ? "等待重新连接" : "正在读取连接状态"}</small></div>
          <button type="button" className="im-text-button" onClick={onAccountSettings} data-testid="im-me-matrix-settings">账号与设备<ChevronRight size={15} /></button>
        </div>
        {matrix && <ShareField label="Matrix 账号" value={matrix.account} testId="im-me-matrix-id" onCopied={setNotice} copyOnClick />}
        {onAgentSharing && <button className="im-my-row" type="button" onClick={onAgentSharing} data-testid="im-me-agent-sharing">
          <Share2 size={19} aria-hidden="true" /><span><strong>Agent 共享</strong></span><ChevronRight size={16} aria-hidden="true" />
        </button>}
        {notice && <small role="status">{notice}</small>}
      </section>}
      <button className="im-my-row im-my-approvals" type="button" onClick={onApprovals} data-testid="im-me-approvals">
        <ShieldCheck size={19} aria-hidden="true" /><span><strong>审批记录</strong>{pending > 0 && <small>{pending} 项待处理</small>}</span><ChevronRight size={16} aria-hidden="true" />
      </button>
    </div>
  </Modal>;
}
