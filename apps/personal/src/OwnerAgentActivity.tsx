import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, LockKeyhole } from "lucide-react";
import { Avatar } from "./ContactAvatar";
import { ChatBubble } from "./ChatMessage";
import { RichText } from "./Markdown";
import type { PersonalDesktopBridge } from "./desktop-contract";
import type { OwnerAgentActivity as Activity, OwnerAgentActivityHistory as History } from "./federated-agent-contract";
import type { MatrixCommand, MatrixSnapshot } from "./matrix-contract";
import "./owner-agent-activity.css";

const grantStatus = { active: "有效", exhausted: "额度用完", expired: "已到期", revoked: "已撤销" };
const callStatus = { pending: "等待授权", allowed: "已允许", running: "运行中", succeeded: "等待投递确认", failed: "执行失败",
  unknown: "待核查", denied: "已拒绝", expired: "已过期", revoked: "已撤销" };
const displayTime = (time: string) => new Date(time).toLocaleString();

type Props = {
  bridge: PersonalDesktopBridge;
  account: NonNullable<MatrixSnapshot["account"]>;
  friendNames: ReadonlyMap<string, string>;
  initialConversationId?: string;
  toolbar?: ReactNode;
  onBack(): void;
};

export function OwnerAgentActivity({ bridge, account, friendNames, initialConversationId, toolbar, onBack }: Props) {
  const [activity, setActivity] = useState<Activity>();
  const [agentId, setAgentId] = useState("");
  const [mode, setMode] = useState<"conversations" | "sharing">("conversations");
  const [selected, setSelected] = useState(initialConversationId);
  const [history, setHistory] = useState<History>();
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const { mxid, deviceId } = account;
  const command = useCallback(async (input: MatrixCommand) => {
    if (!bridge.matrix) throw new Error("此设备没有 Matrix 连接");
    const snapshot = await bridge.matrix({ ...input, expectedAccount: mxid, ...(deviceId && { expectedDeviceId: deviceId }) });
    if (snapshot.account?.mxid !== mxid || (deviceId && snapshot.account.deviceId !== deviceId)) throw new Error("当前 Matrix 账号或设备已变化");
    return snapshot;
  }, [bridge, mxid, deviceId]);

  const reload = useCallback(async () => {
    const result = await command({ action: "owner-agent-activity" });
    if (!result.ownerAgentActivity) throw new Error("Agent 活动暂不可用");
    return result.ownerAgentActivity;
  }, [command]);

  useEffect(() => {
    let stopped = false;
    let running = false;
    let queued = false;
    async function refresh() {
      if (stopped) return;
      if (running) { queued = true; return; }
      running = true;
      try {
        const next = await reload();
        if (!stopped) { setActivity(next); setLoadError(""); }
      } catch (error) {
        if (!stopped) {
          setActivity(undefined);
          setHistory(undefined);
          setLoadError(error instanceof Error ? error.message : "暂时无法读取 Agent 活动");
        }
      } finally {
        running = false;
        if (queued) { queued = false; void refresh(); }
      }
    }
    void refresh();
    const unsubscribe = bridge.onMatrixChanged?.(() => void refresh());
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 10_000);
    return () => { stopped = true; unsubscribe?.(); window.clearInterval(timer); };
  }, [bridge, reload]);

  const conversation = activity?.conversations.find(row => row.id === selected);
  const conversationId = conversation?.id;
  useEffect(() => {
    if (!conversationId) return;
    let stale = false;
    void command({ action: "owner-agent-activity", conversationId }).then(result => {
      if (stale) return;
      const latest = result.ownerAgentActivityHistory;
      setHistory(previous => {
        if (!latest || previous?.conversationId !== latest.conversationId ||
            !latest.turns.some(turn => previous.turns.some(item => item.id === turn.id))) return latest;
        const turns = new Map([...previous.turns, ...latest.turns].map(turn => [turn.id, turn]));
        return { ...latest, beforeId: previous.beforeId, turns: [...turns.values()] };
      });
    }).catch(error => {
      if (!stale) { setHistory(undefined); setActionError(String(error.message ?? error)); }
    });
    return () => { stale = true; };
  }, [activity, command, conversationId]);

  const open = (id?: string) => {
    setSelected(id);
    setHistory(undefined);
    setActionError("");
  };

  async function mutate(work: () => Promise<unknown>) {
    setBusy(true);
    setActionError("");
    try {
      await work();
    } catch (error) { setActionError(error instanceof Error ? error.message : "操作失败，请重试"); }
    finally {
      try { setActivity(await reload()); setLoadError(""); }
      catch { setActivity(undefined); setHistory(undefined); setLoadError("暂时无法读取 Agent 活动"); }
      setBusy(false);
    }
  }

  const names = new Map(activity?.agents.map(agent => [agent.id, agent.name]));
  const selectedAgent = activity?.agents.find(agent => agent.id === agentId);
  const friendName = (roomId: string, mxid: string) => friendNames.get(roomId) || mxid;
  const currentHistory = history?.conversationId === conversationId ? history : undefined;
  const beforeId = currentHistory?.beforeId;
  const turns = currentHistory?.turns ?? [];
  const rows = activity?.conversations.filter(row => !agentId || row.agentId === agentId) ?? [];

  async function moreHistory(id: string, cursor: string) {
    setBusy(true);
    try {
      const result = await command({ action: "owner-agent-activity", conversationId: id, beforeId: cursor });
      const page = result.ownerAgentActivityHistory;
      if (page) setHistory(previous => {
        if (!previous || previous.conversationId !== id || previous.beforeId !== cursor) return previous;
        const turns = new Map([...page.turns, ...previous.turns].map(turn => [turn.id, turn]));
        return { ...page, turns: [...turns.values()] };
      });
    } catch (error) { setActionError(error instanceof Error ? error.message : "读取较早消息失败"); }
    finally { setBusy(false); }
  }

  return <>
    <header className="im-header" data-testid="owner-agent-activity">
      <button type="button" className="im-icon owner-activity-back" aria-label={conversation ? "返回外部会话列表" : "返回聊天"} data-testid="owner-agent-activity-back"
        onClick={() => conversation ? open() : onBack()}><ArrowLeft size={19} /></button>
      {toolbar}
      <div className="im-header-copy">
        <strong>{conversation ? `${friendName(conversation.roomId, conversation.peerMxid)} 与 ${names.get(conversation.agentId) ?? "Agent"}` : "Agent 活动"}</strong>
        {conversation && <small>好友与我的 Agent · 主人只读</small>}
      </div>
    </header>
    {loadError && <p className="im-error owner-activity-message" role="alert">{loadError}</p>}
    {actionError && <p className="im-error owner-activity-message" role="alert">{actionError}</p>}
    {conversation ? <div className="im-timeline matrix-timeline owner-activity-timeline" data-testid="owner-agent-activity-history">
      <p className="im-composer-hint"><LockKeyhole size={14} aria-hidden="true" /> 好友已确认共享这里显示的消息。</p>
      {beforeId && <button type="button" className="im-text-button" data-testid="owner-agent-activity-more" disabled={busy}
        onClick={() => void moreHistory(conversation.id, beforeId)}>加载较早的消息</button>}
      {!currentHistory && !actionError && <p className="im-composer-hint" role="status">正在加载对话…</p>}
      {turns.map(turn => <div className="matrix-agent-turn" key={turn.id}>
        <ChatBubble incoming label={friendName(conversation.roomId, conversation.peerMxid)} testId="im-message" messageId={turn.id}>
          <strong className="matrix-agent-result-author">{friendName(conversation.roomId, conversation.peerMxid)}</strong>
          <RichText text={turn.prompt} />
        </ChatBubble>
        {turn.reply ? <ChatBubble incoming label={names.get(conversation.agentId) ?? "Agent"} testId="im-message" messageId={`${turn.id}-reply`}>
          <strong className="matrix-agent-result-author">{names.get(conversation.agentId) ?? "Agent"}</strong>
          <RichText text={turn.reply} />
        </ChatBubble> : <p className="matrix-agent-delivery">{callStatus[turn.state]}</p>}
      </div>)}
    </div> : activity ? <div className="owner-activity-body">
      <div className="owner-activity-controls">
        <div className="owner-activity-tabs" role="group" aria-label="Agent 活动视图">
          <button type="button" className="friends-button" data-testid="owner-agent-activity-conversations" aria-pressed={mode === "conversations"}
            onClick={() => { setMode("conversations"); setActionError(""); }}>外部会话</button>
          <button type="button" className="friends-button" data-testid="owner-agent-activity-sharing" aria-pressed={mode === "sharing"}
            onClick={() => { setMode("sharing"); setActionError(""); setAgentId(id => id || activity.agents[0]?.id || ""); }}>分享与授权</button>
        </div>
        <label className="friends-field">Agent
          <select value={agentId} data-testid="owner-agent-activity-agent" onChange={event => { setAgentId(event.target.value); setActionError(""); }}>
            {mode === "conversations" && <option value="">全部 Agent</option>}
            {activity.agents.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </select>
        </label>
      </div>
      {mode === "conversations" ? rows.length ? rows.map(row => <button key={row.id} type="button" className="im-chat-row"
        data-testid="owner-agent-activity-row" onClick={() => open(row.id)}>
        <Avatar contact={{ id: row.peerMxid, name: friendName(row.roomId, row.peerMxid), kind: "human", color: "blue" }} />
        <span className="owner-activity-row-label"><strong>{friendName(row.roomId, row.peerMxid)} 与 {names.get(row.agentId) ?? "Agent"}</strong>
          <small>{row.turnCount} 轮 · {row.lastUsedAt ? `最近使用 ${displayTime(row.lastUsedAt)}` : "尚未运行"}</small></span>
      </button>) : <p className="im-list-empty">还没有确认共享记录的外部会话。</p> : selectedAgent && activity.friends.length
        ? activity.friends.map(friend => {
          const shared = friend.sharedAgentIds.includes(selectedAgent.id);
          const grants = friend.grants.filter(grant => grant.agentId === selectedAgent.id);
          return <section key={friend.roomId} className="owner-activity-friend" data-testid="owner-agent-activity-friend">
            <div className="owner-activity-friend-heading">
              <div><strong>{friendName(friend.roomId, friend.peerMxid)}</strong><small>{!shared ? "未分享" : friend.availableAgentIds.includes(selectedAgent.id) ? "已分享 · 可申请对话" : "已分享 · 暂不可用"}</small></div>
              {(shared || selectedAgent.shareable) && <button type="button" className="friends-button" disabled={busy} data-testid="owner-agent-activity-share"
                onClick={() => void mutate(() => command({ action: "agent-share-one", roomId: friend.roomId, expectedVersion: friend.directoryRevision,
                  agentId: selectedAgent.id, enabled: !shared }))}>{shared ? "停止分享" : "分享 Agent"}</button>}
            </div>
            {grants.map(grant => <div key={grant.id} className="owner-activity-friend-heading" data-testid="owner-agent-activity-grant">
              <div><strong>{grantStatus[grant.status]}{grant.status === "active" && ` · 剩余 ${grant.usesRemaining} 次`}</strong>
                <small>{grant.activeCount > 0 && "使用中 · "}{grant.lastUsedAt ? `最近使用 ${displayTime(grant.lastUsedAt)}` : "尚未使用"}{grant.expiresAt && ` · 到期 ${displayTime(grant.expiresAt)}`}</small></div>
              {(grant.status === "active" || (grant.status === "exhausted" && grant.activeCount > 0)) &&
                <button type="button" className="friends-button" data-testid="owner-agent-activity-revoke" disabled={busy}
                onClick={() => void mutate(() => command({ action: "agent-revoke", roomId: friend.roomId, grantId: grant.id, version: grant.version }))}>
                撤销授权
              </button>}
              {activity.conversations.some(row => row.id === grant.conversationId) &&
                <button type="button" className="im-text-button" onClick={() => open(grant.conversationId)}>查看对话</button>}
            </div>)}
          </section>;
        }) : <p className="im-list-empty">{selectedAgent ? "完成好友设备核验后，可在这里逐个分享。" : "当前没有可管理的 Agent。"}</p>}
    </div> : !loadError && <p className="im-list-empty" role="status">正在同步 Agent 活动…</p>}
  </>;
}
