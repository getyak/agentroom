import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, ChevronRight, LockKeyhole, MessagesSquare, ShieldCheck, TriangleAlert } from "lucide-react";
import { agentShareDate } from "./AgentShareStatus";
import { conversationTime } from "./conversation-time";
import { OwnerAgentActivitySharing } from "./OwnerAgentActivitySharing";
import { Avatar } from "./ContactAvatar";
import { ChatBubble } from "./ChatMessage";
import { RichText } from "./Markdown";
import type { PersonalDesktopBridge } from "./desktop-contract";
import type { OwnerAgentActivity as Activity, OwnerAgentActivityHistory as History } from "./federated-agent-contract";
import type { MatrixCommand, MatrixSnapshot } from "./matrix-contract";
import "./owner-agent-activity.css";

const callStatus = { pending: "等待授权", allowed: "已允许", running: "运行中", succeeded: "等待投递确认", failed: "执行失败",
  unknown: "待核查", denied: "已拒绝", expired: "已过期", revoked: "已撤销" };
const displayTime = (time: string) => agentShareDate(Date.parse(time));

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
  const [conversationAgentId, setConversationAgentId] = useState("");
  const [sharingAgentId, setSharingAgentId] = useState("");
  const [mode, setMode] = useState<"conversations" | "sharing">(initialConversationId ? "conversations" : "sharing");
  const [selected, setSelected] = useState(initialConversationId);
  const [history, setHistory] = useState<History>();
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [historyError, setHistoryError] = useState("");
  const [refreshAttempt, setRefreshAttempt] = useState(0);
  const [openerId, setOpenerId] = useState("");
  const openerRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const { mxid, deviceId } = account;
  const command = useCallback(async (input: MatrixCommand) => {
    if (!bridge.matrix) throw new Error("此设备没有 Matrix 连接");
    const snapshot = await bridge.matrix({ ...input, expectedAccount: mxid, ...(deviceId && { expectedDeviceId: deviceId }) });
    if (snapshot.account?.mxid !== mxid || (deviceId && snapshot.account.deviceId !== deviceId)) throw new Error("当前 Matrix 账号或设备已变化");
    return snapshot;
  }, [bridge, mxid, deviceId]);

  const reload = useCallback(async () => {
    const result = await command({ action: "owner-agent-activity" });
    if (!result.ownerAgentActivity) throw new Error("Agent 共享暂不可用");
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
          setLoadError(error instanceof Error ? error.message : "暂时无法读取 Agent 共享");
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
  }, [bridge, reload, refreshAttempt]);

  const conversation = activity?.conversations.find(row => row.id === selected);
  const conversationId = conversation?.id;
  useEffect(() => {
    if (!openerId) return;
    if (conversationId) backRef.current?.focus();
    if (!selected) (openerRef.current ?? backRef.current)?.focus();
  }, [conversationId, openerId, selected]);
  useEffect(() => {
    if (!conversationId) return;
    let stale = false;
    void command({ action: "owner-agent-activity", conversationId }).then(result => {
      if (stale) return;
      const latest = result.ownerAgentActivityHistory;
      if (!latest) throw new Error("暂时无法读取共享对话");
      setHistoryError("");
      setHistory(previous => {
        if (previous?.conversationId !== latest.conversationId ||
            !latest.turns.some(turn => previous.turns.some(item => item.id === turn.id))) return latest;
        const turns = new Map([...previous.turns, ...latest.turns].map(turn => [turn.id, turn]));
        return { ...latest, beforeId: previous.beforeId, turns: [...turns.values()] };
      });
    }).catch(error => {
      if (!stale) { setHistory(undefined); setHistoryError(error instanceof Error ? error.message : "暂时无法读取共享对话"); }
    });
    return () => { stale = true; };
  }, [activity, command, conversationId]);

  const open = (id?: string, source?: string) => {
    if (source) setOpenerId(source);
    setSelected(id);
    setHistory(undefined);
    setHistoryError("");
    setActionError("");
  };

  async function mutate(work: () => Promise<unknown>) {
    setBusy(true);
    setActionError("");
    let succeeded = false;
    try {
      await work();
      succeeded = true;
    } catch (error) { setActionError(error instanceof Error ? error.message : "操作失败，请重试"); }
    finally {
      try { setActivity(await reload()); setLoadError(""); }
      catch { setActivity(undefined); setHistory(undefined); setLoadError("暂时无法读取 Agent 共享"); }
      setBusy(false);
    }
    return succeeded;
  }

  const names = new Map(activity?.agents.map(agent => [agent.id, agent.name]));
  const selectedAgent = activity?.agents.find(agent => agent.id === sharingAgentId) ?? activity?.agents[0];
  const conversationFilter = activity?.agents.some(agent => agent.id === conversationAgentId) ? conversationAgentId : "";
  const sharing = mode === "sharing";
  const filter = sharing ? selectedAgent?.id ?? "" : conversationFilter;
  const friendName = (roomId: string, mxid: string) => friendNames.get(roomId) || mxid;
  const currentHistory = history?.conversationId === conversationId ? history : undefined;
  const beforeId = currentHistory?.beforeId;
  const turns = currentHistory?.turns ?? [];
  const rows = activity?.conversations.filter(row => !conversationFilter || row.agentId === conversationFilter) ?? [];
  const sharedFriends = new Set(activity?.friends.filter(friend => selectedAgent && friend.sharedAgentIds.includes(selectedAgent.id))
    .map(friend => friend.peerMxid));

  async function moreHistory(id: string, cursor: string) {
    setBusy(true);
    setActionError("");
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

  const friend = conversation ? friendName(conversation.roomId, conversation.peerMxid) : "";
  const agent = conversation ? names.get(conversation.agentId) ?? "Agent" : "";
  const ViewIcon = sharing ? ShieldCheck : MessagesSquare;

  return <>
    <header className="im-header owner-activity-header" data-testid="owner-agent-activity">
      <button type="button" ref={backRef} className="im-icon owner-activity-back"
        aria-label={selected ? "返回 Agent 共享" : initialConversationId ? "返回聊天" : "返回个人资料"} data-testid="owner-agent-activity-back"
        onClick={() => selected ? open() : onBack()}><ArrowLeft size={19} aria-hidden="true" /></button>
      {toolbar}
      <div className="im-header-copy">
        <h1>{conversation ? `${friend} 与 ${agent}` : "Agent 共享"}</h1>
        {conversation && <small>好友共享的会话记录</small>}
      </div>
    </header>
    <div className={`im-timeline owner-activity-body ${conversation ? "owner-activity-timeline" : ""}`}>
      <div className="owner-activity-content">
        {loadError && <div className="owner-activity-alert" data-testid="owner-agent-activity-load-error">
          <TriangleAlert size={17} aria-hidden="true" />
          <p role="alert">{loadError}</p>
          <button type="button" className="owner-activity-button" data-testid="owner-agent-activity-retry"
            onClick={() => { setLoadError(""); setRefreshAttempt(attempt => attempt + 1); }}>重新加载</button>
        </div>}
        {(actionError || (conversation && historyError)) && <div className="owner-activity-alert" role="alert">
          <TriangleAlert size={17} aria-hidden="true" /><p>{actionError || historyError}</p>
        </div>}
        {conversation ? <section data-testid="owner-agent-activity-history" aria-label="共享对话记录">
          <div className="owner-activity-readonly">
            <LockKeyhole size={17} aria-hidden="true" />
            <div><strong>只读记录</strong><p>这里只显示好友已同意共享的消息。</p></div>
          </div>
          {beforeId && <button type="button" className="owner-activity-button owner-activity-more"
            data-testid="owner-agent-activity-more" disabled={busy} onClick={() => void moreHistory(conversation.id, beforeId)}>加载较早的消息</button>}
          {!currentHistory && !historyError && <p className="im-list-empty" role="status">正在加载对话…</p>}
          {currentHistory && turns.length === 0 && <p className="im-list-empty">还没有可查看的消息。</p>}
          <ol className="owner-activity-turns">
            {turns.map(turn => <li key={turn.id} className="owner-activity-turn">
              <time dateTime={turn.createdAt}>{displayTime(turn.createdAt)}</time>
              <ChatBubble incoming label={friend} testId="im-message" messageId={turn.id}>
                <strong>{friend}</strong>
                <RichText text={turn.prompt} />
              </ChatBubble>
              {turn.reply ? <ChatBubble incoming label={agent} testId="im-message" messageId={`${turn.id}-reply`}>
                <strong>{agent}</strong>
                <RichText text={turn.reply} />
              </ChatBubble> : <p className="owner-activity-call-state" data-state={turn.state}>
                <span>{agent}</span><strong>{callStatus[turn.state]}</strong>
              </p>}
            </li>)}
          </ol>
        </section> : activity ? <>
          <div className="owner-activity-controls">
            <div className="owner-activity-tabs" role="group" aria-label="Agent 共享视图">
              <button type="button" data-testid="owner-agent-activity-conversations" aria-pressed={!sharing}
                onClick={() => { setMode("conversations"); setActionError(""); }}>
                <MessagesSquare size={17} aria-hidden="true" />外部会话
              </button>
              <button type="button" data-testid="owner-agent-activity-sharing" aria-pressed={sharing}
                onClick={() => { setMode("sharing"); setActionError(""); }}>
                <ShieldCheck size={17} aria-hidden="true" />分享与授权
              </button>
            </div>
            {activity.agents.length > 0 && <label className="owner-activity-filter"><span>Agent</span>
              <select value={filter} data-testid="owner-agent-activity-agent" onChange={event => {
                (sharing ? setSharingAgentId : setConversationAgentId)(event.target.value);
                setActionError("");
              }}>
                {!sharing && <option value="">全部 Agent</option>}
                {activity.agents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>}
          </div>
          <div className="owner-activity-overview">
            <ViewIcon className="owner-activity-overview-icon" size={26} strokeWidth={1.65} aria-hidden="true" />
            <div>
              <h2>{sharing ? selectedAgent?.name ?? "好友访问" : "好友与我的 Agent"}</h2>
              <p>{sharing ? "管理可以发现这个 Agent 的好友及其对话授权。" : "查看好友已同意共享的请求和回复。"}</p>
            </div>
            <div className="owner-activity-total">
              <strong>{sharing ? sharedFriends.size : rows.length}</strong>
              <span>{sharing ? "已分享的好友" : "共享会话"}</span>
            </div>
          </div>
          {sharing ? <OwnerAgentActivitySharing key={selectedAgent?.id} activity={activity} agent={selectedAgent} friendName={friendName} busy={busy}
            onCommand={input => mutate(() => command(input))} onOpen={open} openerId={openerId} openerRef={openerRef} />
            : rows.length > 0 ? <>
              <h3 className="owner-activity-section-title">最近会话</h3>
              <ul className="owner-activity-rows">
                {rows.map(row => {
                  const caller = friendName(row.roomId, row.peerMxid);
                  const recentAt = row.lastUsedAt ?? row.updatedAt;
                  const timeLabel = `${row.lastUsedAt ? "最近使用" : "最近请求"} ${displayTime(recentAt)}`;
                  return <li key={row.id}>
                    <button type="button" className="owner-activity-row" data-testid="owner-agent-activity-row"
                      ref={openerId === row.id ? openerRef : undefined} onClick={() => open(row.id, row.id)}>
                      <Avatar contact={{ id: row.peerMxid, name: caller, kind: "human", color: "blue" }} />
                      <span className="owner-activity-person">
                        <strong>{caller}</strong>
                        <span>与 <b>{names.get(row.agentId) ?? "Agent"}</b></span>
                      </span>
                      <span className="owner-activity-row-meta">
                        <time dateTime={recentAt} title={timeLabel} aria-label={timeLabel}>{conversationTime(recentAt)}</time>
                        <span>{row.turnCount} 次请求{!row.lastUsedAt && " · 尚未运行"}</span>
                      </span>
                      <ChevronRight className="owner-activity-chevron" size={17} aria-hidden="true" />
                    </button>
                  </li>;
                })}
              </ul>
            </> : <div className="owner-activity-empty" data-testid="owner-agent-activity-empty">
              <MessagesSquare size={23} aria-hidden="true" />
              <h3>{conversationFilter ? "这个 Agent 还没有外部会话" : "还没有外部会话"}</h3>
              <p>好友同意共享后，对话记录会出现在这里。</p>
              {conversationFilter && <button type="button" className="owner-activity-button" data-testid="owner-agent-activity-clear-filter"
                onClick={() => setConversationAgentId("")}>查看全部 Agent</button>}
            </div>}
        </> : !loadError && <p className="im-list-empty" role="status">正在同步 Agent 共享…</p>}
      </div>
    </div>
  </>;
}
