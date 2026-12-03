import { FileText, History } from "lucide-react";
import { DecisionView, Modal } from "./ConversationPanels";
import { MCPAccess } from "./MCPAccess";
import type { Artifact, Connection, Decision, Run, Thread } from "./types";

export const runText: Record<string, string> = { queued: "等待回复", running: "正在回复", verifying: "正在保存回复", needs_input: "等待审批", blocked: "需要处理", unknown: "结果待核查", failed: "未完成", cancelled: "已停止", completed: "已回复" };
const confirmedRemoteFailure = (run: Run) => run.mode === "connection" && run.status === "failed" &&
  !run.requiresReconciliation && !run.stopUnconfirmed && !run.cancelPending &&
  (run.remoteStatus === "failed" || run.remoteStatus === "rejected");

export function runLabel(run: Run) {
  if (run.cancelPending) return "正在确认停止";
  if (run.remoteReconnecting) return "正在重连，核查原任务";
  if (run.status === "blocked" && run.remoteStatus === "input-required" && run.tormieNoteReview) return "等待 Tormie 审阅";
  if (run.requiresReconciliation || run.stopUnconfirmed) return "结果待核查";
  if (confirmedRemoteFailure(run)) return "远端执行失败";
  if (run.status === "failed" && run.deliveryState === "not_sent") return "未发送";
  if (run.status === "completed" && run.participation?.action === "silence") return "保持安静";
  if (run.status === "completed" && run.participation?.action === "reaction") return `回应了 ${run.participation.emoji}`;
  return runText[run.status];
}

export function runRecovery(run: Run) {
  if (confirmedRemoteFailure(run)) return run.groupTask ? null : { action: "details", label: "查看执行记录" };
  const hasReceipt = run.externalTaskId || run.contextDispatch && ["unknown", "result_received"].includes(run.contextDispatch.receiptState);
  if ((!run.groupTask || run.requiresReconciliation) && hasReceipt && !run.stopUnconfirmed && !run.cancelPending) {
    return { action: "reconcile", label: "核查原任务" };
  }
  if (run.status === "unknown" || run.requiresReconciliation) {
    return run.mode === "connection" ? { action: "connection", label: "检查连接" } : { action: "details", label: "查看执行记录" };
  }
  return run.groupTask ? null : { action: "retry", label: "重试" };
}

export function ConversationDetails({ thread, connections, busy, onClose, onRead, onRun, onDecide }: {
  thread: Thread; connections: Connection[]; busy: string; onClose: () => void;
  onRead: (artifact: Artifact) => void; onRun: (run: Run, action: string) => void;
  onDecide: (decision: Decision, choice: string) => void;
}) {
  return <Modal title="聊天记录与成果" className="im-details-dialog" onClose={onClose}>
    <div className="im-conversation-details" data-testid="im-conversation-details">
      <MCPAccess threadId={thread.id} refreshToken={thread.memberIds?.join(",")} />
      <section><h3><FileText size={17} />成果<span>{thread.artifacts.length}</span></h3>
        {thread.artifacts.length ? thread.artifacts.map((artifact, i) => <button key={artifact.id} className="im-result-row" data-testid="im-artifact" onClick={() => onRead(artifact)}><FileText size={21} /><span><strong>{artifact.title}</strong><small>第 {i + 1} 份 · {artifact.verifiedAt ? "文件已核验" : "尚未核验"} · {artifact.size.toLocaleString()} 字节</small></span></button>) : <p className="im-field-hint">这段聊天还没有保存成果。</p>}
      </section>
      <section><h3><History size={17} />执行记录<span>{thread.runs.length}</span></h3>
        {thread.runs.map(run => {
          const recovery = ["blocked", "failed", "unknown"].includes(run.status) ? runRecovery(run) : null;
          return <div key={run.id} className="im-execution-record" data-testid="im-execution-record">
          <div className="im-execution-heading"><strong>{run.contactSnapshot?.name || (run.mode === "local" ? "本地整理" : run.mode === "connection" ? connections.find(c => c.id === run.connectionId)?.name || "原连接" : "本机助手")}</strong><span>{runLabel(run)}</span></div>
          <time>{new Date(run.createdAt).toLocaleString("zh-CN")}</time>
          {run.error && <p className="im-error">{run.error}</p>}
          {recovery && recovery.action !== "details" && <button className="im-text-button" disabled={busy === run.id} onClick={() => onRun(run, recovery.action)}>{recovery.label}</button>}
          {run.status === "cancelled" && run.externalTaskId && <button className="im-text-button" disabled={busy === run.id} onClick={() => onRun(run, "reconcile")}>核查原任务</button>}
          <details><summary data-testid="im-execution-toggle">执行详情</summary>{run.contextDispatch ? <p data-testid="im-context-dispatch">{({ bootstrap: "首次建立独立会话", delta: "增量上下文", rebuild: "重新建立独立会话" })[run.contextDispatch.mode]} · 本轮 {run.contextDispatch.messageCount} 条消息 · 沿用 {run.contextDispatch.retainedMessageCount} 条 · 发送 {run.contextDispatch.bytes.toLocaleString()} 字节<br />{({ prepared: "输入已固定，尚未派发", sending: "输入已派发，等待回执", result_received: "完成回执已核对，等待保存", completed: "完成回执与回复已保存", unknown: "结果待核查，不会自动重发", not_sent: "本轮尚未发送", cancelled: "本机助手已停止，下一次消息会开启新会话" })[run.contextDispatch.receiptState]}{run.contextDispatch.reason && ` · ${run.contextDispatch.reason === "identity_or_membership_changed" ? "身份、模型或成员发生变化" : "资料范围或会话文件发生变化"}`}</p> : run.contactId && <p data-testid="im-context-dispatch">兼容模式 · 每轮提供授权上下文</p>}{run.inputReceipt && <p>{run.inputReceipt.state === "acknowledged" ? "已回应本次读取的上下文" : "上下文已提交，尚未收到有效回应"} · {run.inputReceipt.messageIds.length} 条消息</p>}{run.participation?.action === "silence" && <p>本次未公开发言：{run.participation.reason}</p>}{run.routingReason && <p>{run.routingReason}</p>}{run.externalTaskId && <p>任务编号：{run.externalTaskId}</p>}{run.remoteReceipt !== undefined && <><h4>原始回执</h4><pre tabIndex={0}>{JSON.stringify(run.remoteReceipt, null, 2)}</pre></>}{run.externalVerification !== undefined && <><h4>核验范围</h4><pre tabIndex={0}>{JSON.stringify(run.externalVerification, null, 2)}</pre></>}</details>
          </div>;
        })}
        {!thread.runs.length && <p className="im-field-hint">还没有执行记录。</p>}
      </section>
      {thread.decisions.length > 0 && <section><h3>审批记录</h3>{thread.decisions.map(decision => <DecisionView key={decision.id} decision={decision} busy={busy === decision.id} onDecide={choice => onDecide(decision, choice)} />)}</section>}
      {thread.events.length > 0 && <section><h3>会话进展</h3><ol className="event-list">{thread.events.map(event => <li key={event.id}><time>{new Date(event.createdAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })}</time><span>{event.text}</span></li>)}</ol></section>}
    </div>
  </Modal>;
}
