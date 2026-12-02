import { useRef, useState } from "react";
import { api, key } from "./api";
import { Modal } from "./ConversationPanels";
import type { Connection, Contact, Decision, TaskTeamStep, Thread } from "./types";

const emptyStep = (contact?: Contact): TaskTeamStep => ({ contactId: contact?.id ?? "", instruction: "", expectedIdentity: contact?.taskTeamIdentity });
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "暂时无法保存这次组队。";

export function TaskTeamDialog({ source, proposal, contacts, connections, onClose, onStarted }: {
  source: Thread; proposal?: Decision; contacts: Contact[]; connections: Connection[];
  onClose: () => void; onStarted: (thread: Thread) => void;
}) {
  const proposed = proposal?.taskTeamDraft;
  const lastRequest = proposed?.sourceMessageId ? source.messages.find(message => message.id === proposed.sourceMessageId)
    : source.messages.findLast(message => message.role === "user");
  const available = contacts.filter(contact => contact.kind === "agent" && contact.availability === "ready" && contact.added !== false && !contact.externalGuest &&
    (contact.binding?.type === "local" || connections.some(connection => contact.binding?.type === "connection" &&
      connection.id === contact.binding.connectionId && connection.type === "a2a" && !connection.nativeService)));
  const firstContact = available.find(contact => source.memberIds?.includes(contact.id));
  const [title, setTitle] = useState(proposed?.title ?? "临时组队");
  const [text, setText] = useState(proposed?.text ?? (lastRequest?.text || "").slice(0, 8000));
  const [steps, setSteps] = useState(proposed?.steps ?? [emptyStep(firstContact), emptyStep()]);
  const [attachmentIds, setAttachmentIds] = useState<string[]>(proposed?.attachmentIds ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submission = useRef<{ payload: string; clientId: string }>(null);
  const submitting = useRef(false);
  const attachments = lastRequest?.attachments?.filter(attachment => attachment.id && !attachment.media && attachment.text.trim()) ?? [];
  const distinct = new Set(steps.map(step => step.contactId)).size;
  const ready = title.trim() && text.trim() && distinct >= 2 && distinct <= 3 &&
    steps.every(step => step.instruction.trim() && step.expectedIdentity && available.some(contact => contact.id === step.contactId && contact.taskTeamIdentity === step.expectedIdentity));
  const changeStep = (index: number, change: Partial<TaskTeamStep>) =>
    setSteps(previous => previous.map((step, position) => position === index ? { ...step, ...change } : step));

  const start = async () => {
    if (!ready || submitting.current) return;
    const task = { title, text, steps, attachmentIds };
    const command = { ...task, sourceMessageId: lastRequest?.id };
    const payload = JSON.stringify(command);
    if (submission.current?.payload !== payload) submission.current = { payload, clientId: key() };
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const clientId = submission.current.clientId;
      if (proposal) {
        const result = await api<Thread>(`/decisions/${proposal.id}`, { choice: "approve", version: proposal.version, clientId, taskTeam: task });
        const teamId = result.decisions.find(decision => decision.id === proposal.id)?.result?.threadId;
        if (!teamId) throw new Error("未找到这次组队的回执，请重试原确认。");
        onStarted(await api<Thread>(`/threads/${teamId}`));
      } else {
        onStarted(await api<Thread>(`/chats/${source.id}/task-team`, { ...command, clientId }));
      }
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return <Modal title="临时组队" className="im-dialog" onClose={() => { if (!submitting.current) onClose(); }}>
    <form className="im-form im-task-team-form" data-testid="im-task-team-form" onSubmit={event => { event.preventDefault(); void start(); }}>
      <label className="im-field">群名<input data-testid="im-task-team-title" maxLength={80} required disabled={busy} value={title} onChange={event => setTitle(event.target.value)} /></label>
      <label className="im-field">任务摘要<textarea data-testid="im-task-team-summary" maxLength={8000} rows={3} required disabled={busy} value={text} onChange={event => setText(event.target.value)} /></label>
      <p className="im-field-hint">选择 2–3 位 Agent。开场只带这份任务摘要及选中的资料。</p>
      {steps.map((step, index) => {
        const selected = available.find(contact => contact.id === step.contactId);
        const remote = selected?.binding?.type === "connection";
        const changed = Boolean(step.contactId && selected?.taskTeamIdentity !== step.expectedIdentity);
        return <fieldset key={index} className="im-task-team-step" disabled={busy}>
          <legend>第 {index + 1} 步{index > 0 ? " · 前一步完成后开始" : ""}</legend>
          <label className="im-field">负责人<select data-testid={`im-task-team-agent-${index}`} value={step.contactId} required
            onChange={event => changeStep(index, { contactId: event.target.value, expectedIdentity: available.find(contact => contact.id === event.target.value)?.taskTeamIdentity, sharePrevious: false, shareAttachments: false })}>
            <option value="">选择 Agent</option>
            {available.map(contact => <option key={contact.id} value={contact.id}>{contact.name}{contact.binding?.type === "connection" ? " · 远程 A2A" : ""}</option>)}
          </select></label>
          <label className="im-field">分工<textarea data-testid={`im-task-team-instruction-${index}`} maxLength={2000} rows={2} required
            value={step.instruction} onChange={event => changeStep(index, { instruction: event.target.value })} /></label>
          {changed && <p className="im-error">这个连接或配置已变化，请重新选择负责人。</p>}
          {remote && <p className="im-field-hint">任务摘要和本步指令将发送给此 A2A Agent。</p>}
          {remote && index > 0 && <label><input type="checkbox" data-testid={`im-task-team-share-previous-${index}`} checked={Boolean(step.sharePrevious)}
            onChange={event => changeStep(index, { sharePrevious: event.target.checked })} /> 同时发送已完成的前序交付</label>}
          {remote && attachmentIds.length > 0 && <label><input type="checkbox" data-testid={`im-task-team-share-attachments-${index}`} checked={Boolean(step.shareAttachments)}
            onChange={event => changeStep(index, { shareAttachments: event.target.checked })} /> 同时发送选中的文本附件</label>}
          {steps.length > 2 && <button type="button" className="im-text-button" onClick={() => setSteps(previous => previous.filter((_, position) => position !== index))}>移除这一步</button>}
        </fieldset>;
      })}
      {steps.length < 4 && <button type="button" className="im-text-button" data-testid="im-task-team-add-step" disabled={busy} onClick={() => setSteps(previous => [...previous, emptyStep()])}>添加接力步骤</button>}
      {attachments.length > 0 && <details><summary>从原消息选取文本附件</summary>
        {attachments.map(attachment => <label className="im-task-team-attachment" key={attachment.id}>
          <input type="checkbox" data-testid="im-task-team-attachment" disabled={busy} checked={attachmentIds.includes(attachment.id!)}
            onChange={event => setAttachmentIds(previous => event.target.checked ? [...previous, attachment.id!] : previous.filter(id => id !== attachment.id))} /> {attachment.name}
        </label>)}
      </details>}
      {available.length < 2 && <p className="im-callout">添加并连接至少两位可聊天的 Agent 后即可组队。</p>}
      {error && <p role="alert" className="im-error" data-testid="im-task-team-error">{error}</p>}
      <footer className="im-form-actions"><button type="submit" className="im-primary" data-testid="im-task-team-start" disabled={!ready || busy}>
        {busy ? "正在建群…" : "建群并开始"}</button></footer>
    </form>
  </Modal>;
}

export function TaskTeamProgress({ thread, onUpdated }: { thread: Thread; onUpdated: (thread: Thread) => void }) {
  const team = thread.taskTeam!;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef<{ action: string; clientId: string }>(null);
  const [confirmStop, setConfirmStop] = useState("");
  const locked = useRef(false);
  const runs = thread.runs.filter(run => team.runIds.includes(run.id));
  const completed = runs.filter(run => run.status === "completed").length;
  const waiting = thread.runs.some(run => ["queued", "running", "verifying", "needs_input", "unknown"].includes(run.status)
    || run.requiresReconciliation || run.cancelPending) || thread.decisions.some(decision => decision.state === "pending");
  const unconfirmedStop = thread.runs.find(run => run.mode === "connection" && (!run.externalTaskId || run.phase === "reconcile") &&
    (run.status === "unknown" || run.requiresReconciliation));
  const resumable = runs.find(run => run.mode === "connection" && run.status === "blocked" && run.phase === "prepare" &&
    run.deliveryState === "not_sent" && run.actionState === "not_started" && !run.taskTeamBlock &&
    !run.externalTaskId && !run.stopUnconfirmed && !run.cancelPending && !run.requiresReconciliation &&
    (run.taskTeamRetries ?? 0) < 2 && !thread.decisions.some(decision => decision.runId === run.id) &&
    run.groupTask?.prerequisiteRunIds.every(id => runs.some(prior => prior.id === id && prior.status === "completed")));
  const stepCount = `完成 ${completed} / ${runs.length} 步`;
  const progress = team.finishedAt
    ? team.outcome === "completed" ? "任务已完成" : `已结束 · ${stepCount}`
    : resumable ? `${stepCount} · 第 ${resumable.groupTask?.step} 步未发送`
      : !waiting && completed === runs.length ? "交付已就绪" : stepCount;
  const update = async (action: "retry" | "acknowledge-task-team-stop" | "finish-task-team", runId?: string) => {
    if (locked.current) return;
    locked.current = true;
    const requestKey = runId ? `${action}:${runId}` : action;
    if (request.current?.action !== requestKey) request.current = { action: requestKey, clientId: key() };
    setBusy(true);
    setError("");
    try {
      const resource = action === "retry" ? "threads" : "chats";
      const saved = await api<Thread>(`/${resource}/${thread.id}/${action}`, { clientId: request.current.clientId, ...(runId ? { runId } : {}) });
      setConfirmStop("");
      request.current = null;
      onUpdated(saved);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  return <div className="im-task-team-progress" data-testid="im-task-team-progress">
    <span>{progress}</span>
    {resumable && !team.finishedAt && <button type="button" className="im-text-button" disabled={busy}
      data-testid="im-task-team-retry" onClick={() => void update("retry", resumable.id)}>
      继续第 {resumable.groupTask?.step} 步
    </button>}
    {!team.finishedAt && <button type="button" className="im-text-button" disabled={waiting || busy} data-testid="im-task-team-finish" onClick={() => void update("finish-task-team")}>
      {completed === runs.length ? "完成任务" : "结束任务"}</button>}
    {unconfirmedStop && !team.finishedAt && <button type="button" className="im-text-button" disabled={busy}
      data-testid="im-task-team-check-stop" onClick={() => setConfirmStop(unconfirmedStop.id)}>原任务停止确认</button>}
    {confirmStop && <Modal title="确认原任务已停止" className="im-dialog" onClose={() => { if (!busy) setConfirmStop(""); }}>
      <p>先尝试核查原任务。若仍无法读回，请在原服务检查。确认它已停止或不存在后，AgentRoom 将结束该步骤并阻塞依赖它的后续步骤。</p>
      <button type="button" className="im-primary" data-testid="im-task-team-confirm-stop" disabled={busy}
        onClick={() => void update("acknowledge-task-team-stop", confirmStop)}>已核对，任务已停止或不存在</button>
    </Modal>}
    {error && <p role="alert" className="im-error">{error}</p>}
  </div>;
}
